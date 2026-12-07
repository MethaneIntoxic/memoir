# Storage that grows

Status: design only. No app behaviour changes in this document. Follows `17-true-diary-plan.md` section 3
("Make it safe") and keeps the property that `18-two-step-deploy.md` exists to protect: the live app can
be rolled back to an older build without losing or corrupting what the newer build wrote.

The library lives only on the device. There is no server copy. A storage bug is permanent loss of someone's
diary, so every choice below is judged first on "can this lose a memoir?" and only second on speed.

Revision 2 (after review). Changes from revision 1: a release order that fixes the old builds first
(3.8), the pass-through and sealed-envelope specs (3.9, 3.10), an append-only inbox with tracked pending
imports (3.6), a Delete all that cannot be undone or half-done by an older build (3.11), and a split phase
list (section 8).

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
- **Never touch the old database's version.** `memoir.client` stays at version 1 with its `memoir.archive`
  record. Raising its version would make every older build fail to open it (1.1).
- **The old builds are the real risk, so fix them first.** Today's `updateIndexedArchive` rewrites the
  whole library through `parseMemoir` on any save, which strips every field it does not know from every
  memoir. A stale tab or a rollback is enough. Step 2 plus **P1a** (a storage-path pass-through, 3.9) stops
  that for every build from then on. Sealed memoirs get a **sealed envelope** (3.10) so no shipped build can
  ever show one.
- **Rollback floor = release A**, a build that reads and writes the new layout but is not allowed to start a
  migration. The migrating release B differs from A by one switch. Rolling back from B to A is a no-op for
  data. The rollback script refuses anything older than A once B is live. An older build that is
  nevertheless running sees one valid "notice" memoir and an otherwise empty library, and nothing it writes
  is lost (3.7).
- **Release order** (3.8): step 1 (live), step 2 plus P1a, wait, the feature batch with the sealed envelope
  and P1b, A, wait, B, UI refactor, C. A and B must not ship together.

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
| API | `updateArchive(transform, signal)` returns `{memoirs, unreadable}` | One `readwrite` transaction, `durability: 'strict'`: read receipt, read record, read corrupt copy, run `transform` synchronously, put the whole record. Unreadable records are carried through verbatim inside `memoirs`. **Every readable memoir is re-serialised from its `parseMemoir` output**, so fields the build does not know are dropped from all of them on any save. |
| Callers | `App.tsx` `commitArchive`: save (`persistDraft`), delete one, import one `.memoir`, restore backup (whole-library `mergeLibrary`) | Plus `clearArchiveStorage` (Delete all) and `readArchiveWithReport` (load, backup). |
| Memory | `App.tsx` keeps every memoir with every photo in React state and `memoirsRef` | List, search, Year and Month book all read the same array. |
| Backup | `library-backup.ts`, `backup-flow.ts` | Packs a `readonly Memoir[]` into a ZIP one memoir at a time, but the caller holds the whole library and then the whole file in memory. Restore merges by id, newer `updatedAt` wins, never deletes. `mergeLibrary` **throws** if any incoming memoir is invalid. The backup format version is `1`; a reader that sees another version refuses the file ("made with a different version of Memoir"). |
| Health | `storage-health.ts` | `persist()`, `persisted()`, `estimate()` and last-backup time (localStorage `memoir.last-backup.v1`). The estimate is read for display only. |
| Desktop | `desktop/main.cjs` | The packaged app loads `file://.../index.html` (`loadFile`). Only the dev mode loads an `http://` URL (`MEMOIR_DESKTOP_RENDERER_URL`). The local server on port 8787 serves the API, not the renderer, so the library's origin does not depend on that port. |

What the older builds do. The rollback target today is `deploy/step-1`, a fork of the old app (before
`updateArchive` and the lock existed). It:

- writes the **whole in-memory list** with `writeArchive(list)`, takes no lock, and re-reads nothing inside
  the transaction;
- rebuilds every memoir with `parseMemoir`, which **drops every field it does not know**. It knows `dayDate`
  and `takenAt`. It does not know `feeling`, `sealedUntil`, `people`, `places` or `ownWords`;
- keeps unreadable records inside the array verbatim, and understands the version 2 and 3 envelope, the
  pending-clear marker and a `fallbackRevision` it finds;
- **overwrites a stored value that is not a version 2 or 3 envelope without keeping a spare copy**
  (`writeArchiveToIndexedDb` builds the new payload from the memoirs and the unreadable ones only), and
  **never reads the IndexedDB `memoir.archive.corrupt` key** (it only removes it in Delete all);
- on a failed IndexedDB write, falls back to writing the library into localStorage.

Current master (step 2 era) does keep spare copies and reads the corrupt key, but shares the field-dropping
rewrite described in the table. Both show sealed memoirs normally, because they do not know the seal.

### 1.1 Four ways an older build can be hurt by a format change

I ran the first two against the current `storage.ts` (throw-away test, not committed).

1. **Unknown envelope in `memoir.archive`.** If a new build stores `{version: 4, ...}` there, an older build
   reads it as damage ("1 memoir couldn't be read", empty library). Its first save then writes a fresh
   version 3 record containing only the new memoir and copies the version 4 value into
   `memoir.archive.corrupt` (step 1 does not even keep that copy). Nothing is destroyed by master, but the
   library looks gone. So: **the live key must keep holding a valid version 3 envelope.**
2. **A valid version 3 envelope with extra fields** (`{version: 3, memoirs: [], v4: {...}}`) reads as an
   empty library with no warning. The older build's first save writes `{version: 3, memoirs: [theNewOne],
   fallbackRevision}`: the extra field is dropped. This is the sentinel design in 3.6.
3. **Raising the database version.** `indexedDB.open('memoir.client', 1)` on a version 2 database fails with
   `VersionError`. Today's code catches that and falls back to localStorage (and on a failed save, the
   step-1 build writes the library into localStorage). An upgrade also waits for every old connection to
   close (`blocked`). So: **never change `memoir.client`'s version or stores.**
4. **Field stripping.** Any save in any shipped build rewrites every memoir through its own `parseMemoir`.
   A newer field (a seal, a feeling, names) disappears from every memoir the first time a stale tab or a
   rolled-back build saves. A sealed memoir saved this way is **open** afterwards. This needs no migration to
   happen; it is why section 3.8 starts with the old builds.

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
WKWebView was not measured (the in-app debug page in phase 5d exists to measure it). Structured clone of
the library costs about as much as the put itself (260 ms at 120 memoirs), and every save also holds the old
and new copies in memory.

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
  Decided: data URL strings in the first layout, with an `encoding` field on each record so bytes can come
  later without another migration.
- One record per photo means a memoir opens by reading about 1 MB, never the library.

## 3. Target layout

### 3.1 Database

Name `memoir.library`, version 1, opened with one cached connection that closes itself on `versionchange`
(so a later release can add a store without waiting for old tabs) and is reopened when its `close` event
fires (Safari drops IndexedDB connections after the page was in the background). Always access it under the
existing Web Lock `memoir.archive`, so new and old builds exclude each other where the lock exists (3.5,
lease).

| Store | Key | Value | Indexes |
|---|---|---|---|
| `meta` | out-of-line string | small records (below) | none |
| `memoirs` | `id` | `MemoirRecord` | `byDay` on `dayKey`, `byUpdatedAt` on `updatedAt` |
| `assets` | `[memoirId, id]` | `AssetRecord` | none. All of a memoir's assets are one key range `[memoirId, ''] .. [memoirId, '￿']` |
| `salvage` | `key` (string) | `SalvageRecord` | none |
| `tombstones` | `id` | `Tombstone` | none |

Why these indexes. `byUpdatedAt` serves the imports (3.6), "changed since the last backup" and any future
sync. `byDay` serves Year view and "On this day" if the list is ever paged. Neither is needed for the first
release, because all text records are loaded at start. They are cheap to create now and a later
`createIndex` needs a version bump, so create both. The assets key is composite because asset ids are only
unique inside a memoir (fixtures and old `.memoir` files reuse ids such as `asset-1`). `salvage` has a
deterministic key (`<kind>:<sha-256 of the canonical raw JSON>`) so that repeating an import cannot add a
second copy.

### 3.2 Record shapes

```ts
// meta['library']
type LibraryMeta = {
  format: 1                       // layout version. A build that only knows 1 refuses to write 2 or higher.
  createdAt: string
  authoritative: boolean          // true only after a verified migration, or on a fresh install in a B build
  origin: 'fresh' | 'migrated'
  migrationId?: string
  sentinelAt?: string             // set when this library first wrote its sentinel to memoir.client
  clearedAt?: string              // set by Delete all: nothing older than this is imported (3.6)
  lastWrite?: { at: string; build: string }
  // Kept in the same transaction as each save. Used by Settings, the quota check and the backup reminder.
  stats: { memoirs: number; photoBytes: number; audioBytes: number; textBytes: number }
}

// meta['migration']
type MigrationState =
  | { state: 'idle' }
  | { state: 'copying'; id: string; startedAt: string; attempts: number; source: SourceFingerprint; copied: number; total: number }
  | { state: 'blocked'; id: string; reason: 'quota' | 'memory' | 'verify-failed' | 'error'; at: string; attempts: number; retryAfter?: string; detail?: string }
  | { state: 'committed'; id: string; at: string; source: SourceFingerprint }
type SourceFingerprint = { updatedAt: string; count: number; unreadable: number; ids: string }  // ids = hash of the sorted "id@updatedAt" list

// meta['imports']  what the retire/inbox step (3.6) has done and still owes
type ImportsState = {
  preV4: 'none' | 'pending' | 'done' | 'ignored'   // 'pending' whenever memoir.archive.pre-v4 exists and has not been fully imported
  preV4Fingerprint?: SourceFingerprint
  base: Record<string, string>                      // id -> updatedAt in the last full snapshot seen from the old side (three-way base)
  lastFallbackRevision?: string                     // last localStorage fallback applied
  renamed: Array<{ oldId: string; newId: string | null; key: string }>  // duplicate ids from migration; key = content fingerprint; newId null = the one that kept the id
  held: Array<{ inboxKey: string; reason: 'older-than-clear'; count: number }>   // snapshots that were not imported, waiting for an answer
  scrub: string[]                                   // ids deleted here that may still sit in pre-v4/inbox/salvage (privacy, 3.6)
}

// meta['notices']  things Settings and the Library screen must ask the person, one record per kind
type Notice =
  | { kind: 'old-delete-all'; at: string; state: 'open' | 'kept' | 'removed' }
  | { kind: 'old-removed'; at: string; ids: string[]; state: 'open' | 'kept' | 'removed' }   // an older build no longer lists these
  | { kind: 'old-held'; at: string; count: number; state: 'open' | 'added' | 'removed' }
  | { kind: 'quota'; at: string; level: 'amber' | 'red' }

// meta['lease']  { holder: string; token: number; until: number }   only when navigator.locks is missing (3.5)
// meta['clear-intent']  { marker: string; at: string }              written before a Delete all clears anything (3.11)
// meta['clear-receipt'] { marker: string; at: string }

// memoirs
type MemoirRecord = {
  id: string
  v: 1                            // record schema version
  rev: number                     // +1 on every write of this record
  updatedAt: string               // copy of body.updatedAt (index key)
  dayKey: string                  // memoirDay(body) when written, YYYY-MM-DD (index key)
  body: Record<string, unknown>   // the memoir exactly as stored in the old format (unknown fields, odd values and all),
                                  // with every photo's and the audio's data string moved to `assets` and replaced by
                                  // { size, mime } (see StoredAsset)
  cover?: string                  // asset id for list cards
  swatches?: string[]             // cached day colours (derived, safe to drop)
}
type StoredAsset = { size: number; mime: string }  // replaces `dataUrl` inside body.assets[i] and body.musicTrack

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
  key: string                     // `${kind}:${sha256(raw)}`
  at: string
  kind: 'unreadable-memoir' | 'unparsed-archive' | 'duplicate-id'
  source: 'idb:memoir.archive' | 'idb:memoir.archive.corrupt' | 'ls:memoir.archive.v2' | 'ls:memoir.archive.v1' | 'ls:memoir.archive.corrupt' | 'pre-v4' | 'inbox'
  reason: string
  id: string | null               // what could be seen, same as UnreadableArchiveRecord
  title: string | null            // never the title of a sealed memoir
  raw: unknown                    // verbatim
}

// tombstones: a delete that must outlive a stale old tab
type Tombstone = { id: string; updatedAt: string; deletedAt: string }
```

`body` keeps the stored memoir **as the old format held it**, not the output of `parseMemoir`. The loader
builds the app's `Memoir` from it (`parseMemoir` after putting the data strings back). Saves go through the
same pass-through rules as P1a (3.9), so an unknown field in a v4 record is as safe as one in the old
format. This is also what makes verification raw against raw (3.5, step 4).

The rules that make this safe:

- A memoir's photos never change after they are written (a photo has a new id when it changes), so a save
  only has to write asset records that are new. Removed photos are deleted in the same transaction as the
  memoir record that stopped referencing them.
- Nothing is deleted on inference. An asset record with no memoir, or a memoir that references a missing
  asset, is *reported* (as damage) and left alone. Only an explicit person action (delete memoir, Delete
  all, or answering a notice) removes records.
- A record in `memoirs` that no longer validates stays in the store and is listed as unreadable. It is never
  rewritten by other saves, because saves touch one id.
- `dayKey` is only a hint for the index. The screens keep using `memoirDay(memoir)`, which can change if the
  device's time zone does.

### 3.3 Why a new database and not new stores in `memoir.client`

Adding a store to `memoir.client` needs version 2. That breaks every older build (1.1 item 3), and it
blocks while any old tab holds a connection. A new database name has neither problem, at the price of two
databases that cannot share a transaction. Sections 3.5 and 3.6 are written for that: each step is
idempotent and every commit point is a single transaction in one database.

### 3.4 Mapping the safety features

| Today | In the new layout |
|---|---|
| Unreadable record kept verbatim inside `memoirs` | Migration copies it to `salvage` (`unreadable-memoir`). A record in `memoirs` that stops validating stays where it is. Both are listed by `unreadable` in the load report, with only the id and title that could be seen (a sealed memoir shows `sealedLine`, never its title). |
| `memoir.archive.corrupt` spare copy | `salvage` (`unparsed-archive`), plus the old key itself, which stays untouched in `memoir.client`. Nothing in `salvage` is ever removed by a save. |
| Whole-library "old record kept" | The old live record is copied to `memoir.archive.pre-v4` before it becomes a sentinel (3.6). It stays until release C and C's content check. |
| Delete all and the pending-clear marker | A new marker and receipt that old builds do not know, plus the old key clearing (3.11). |
| localStorage fallback | Unchanged and stays legacy-format. A device without IndexedDB never migrates. The v4 code is only used when IndexedDB opens. |
| `fallbackRevision` handling | Runs unchanged before a migration (it reconciles localStorage into the old record). The sentinel copies the old record's `fallbackRevision`, and an import skips a localStorage copy whose revision it already applied (`imports.lastFallbackRevision`). |
| Duplicate ids in the old array (`mergeLibrary` can meet them) | `memoirs` is keyed by id, so the first keeps its id; each later different memoir gets a fresh id. All are recorded in `imports.renamed` with a content fingerprint, and the raw original goes to `salvage` (`duplicate-id`). Nothing is dropped, and later imports use the map (3.6). |

### 3.5 Migration

One-time, crash-safe, idempotent, resumable. Run by a B build at startup, never on the save path. It is a
state machine; the only commit point is one transaction. Everything before it can be thrown away without
harm. A newer `format` than the build knows (3.7) disables migration, retire and imports.

**Which data is the source.** Decided before anything is copied:

| New library | Old live record | Source |
|---|---|---|
| authoritative | anything | none (not a migration: go to 3.6) |
| not authoritative | a normal library | the live record |
| not authoritative | a **sentinel** | `memoir.archive.pre-v4` plus every `memoir.archive.inbox.*` key. **Never the sentinel.** This is the "new database was lost, old retire was kept" case; copying the sentinel would commit an empty authoritative library and leave the real data orphaned for C to delete. If neither `pre-v4` nor an inbox key exists, start empty and show the notice "Your library wasn't found on this device. You can restore a backup." |
| not authoritative | missing | empty library (fresh install in a B build; it writes a sentinel at creation) |

Preconditions: IndexedDB opens, the format gate passes, the quota pre-flight passes where `estimate()`
exists, and the attempt counter allows it (below). Everything runs under the Web Lock `memoir.archive`.
Without `navigator.locks` (iOS Safari 15.0 to 15.3, some WebViews, and possibly `file://` in the packaged
desktop app: to be checked, see risks) it uses the lease instead.

1. **Reconcile the old format first.** Run today's own `updateArchive` identity pass, which folds a newer
   localStorage fallback into the old IndexedDB record. This is existing, tested code, reused unchanged.
2. **Read.** One `get` of the source. Split it into readable memoirs and unreadable records with the P1a
   reader (3.9), which accepts and rejects exactly what `parseMemoir` does and additionally fails closed on
   sealed envelopes it cannot read. Work out `renamed` (duplicate ids). Record the `SourceFingerprint`.
3. **Copy in batches.** Each batch is one `readwrite` transaction over `memoirs`, `assets`, `salvage`,
   `meta` of about 25 memoirs or 24 MB, whichever comes first. Inside the transaction it reads the lease
   (fencing: abort if the token is not ours, 3.5 lease) and `meta['library']` (abort if it became
   authoritative), writes the batch, and updates `meta['migration']`. Every put is keyed, so repeating a
   batch is harmless; on resume a memoir whose record already has the same `updatedAt` and asset sizes is
   skipped.
   - **Verify each batch as it is written**, in a short `readonly` transaction straight after: read the
     records and assets back, rebuild each stored memoir, and compare it with the source raw memoir
     (3.5, step 4). Then drop that batch's source objects from memory (set the array slots to `undefined`)
     so the peak is the one copy of the source, shrinking as it goes. This matters on iOS.
4. **Verify (final).** Per batch the comparison is **raw against raw**: the rebuilt memoir (record body with
   the data strings put back from `assets`) deep-equals the source object, every data string included.
   `parseMemoir` is not in the comparison (it would hide a dropped field). At the end compare counts of
   readable, unreadable and renamed, and the ids list against the fingerprint. Any difference sets
   `blocked: 'verify-failed'` with the first differing id, leaves the old record authoritative and stops.
5. **Commit.** One transaction in `memoir.library`: re-check the lease and that `meta['library']` is still
   not authoritative, then set `meta['library'] = {authoritative: true, ...}` and `meta['migration'] =
   {state: 'committed'}`. From this instant new, A and B builds use only the new database. A crash before it
   leaves a harmless partial copy and the old record still authoritative.
6. **Retire the old live record** (3.6). Because step 5 already committed, this can crash and be repeated;
   the pending-import tracking in 3.6 is what makes that true.

**Attempts and back-off (iOS memory kills, repeated crashes).** `attempts` is incremented and persisted
(`meta['migration']` and a localStorage mirror `memoir.migration.attempts.v1`, in case the new database is
what is broken) *before* step 2, and reset after step 5. A launch that finds `copying` therefore knows the
last run did not finish. After 2 unfinished attempts the next try waits 1 day, after 3 it waits 3 days, after
4 it stops with `blocked: 'memory'` and the Settings line "Memoir couldn't finish tidying your library. Back
up your library, then try again." with a Try again button. The old library keeps working throughout.

**Quota runs out mid-migration.** Where `estimate()` exists, check first: `quota - usage >= 2.2 x
oldRecordBytes` (new copy, then `pre-v4`). Chrome's 127 MiB wall means the old record is at most about
130 MB there, so about 290 MB. Where `estimate()` is missing (older iOS WebViews) skip the check, work in
batches and rely on `QuotaExceededError`. On a failed check or a thrown `QuotaExceededError`, in one new
transaction: read `meta['library']`; if it is **not** authoritative, `clear` `memoirs`, `assets`, `salvage`
(the unfinished copy is only a copy) and set `blocked: 'quota'` (plus a localStorage flag
`memoir.migration.blocked.v1` in case the meta write itself fails). The old record stays authoritative.
Show "Memoir needs room to tidy your library. Back up your library, then free some space." The check and the
clear share one transaction so a copy that has meanwhile become authoritative is never cleared. There is no
squeeze mode in the first release.

**Lease (no Web Locks).** `meta['lease'] = {holder, token, until}`. Taking it is a compare-and-set
transaction that increments `token`. **Fencing:** every batch transaction and the commit transaction read the
lease and abort if `token` is not the one this run took; each batch also renews `until` (2 minutes ahead).
So a run that stalled (a backgrounded tab) cannot write after another run took over.

**Multi-tab.**

| Situation | What happens |
|---|---|
| Two B tabs start together | The lock (or lease) serialises them. The second sees `authoritative` and goes straight to 3.6. |
| A B tab migrates while an A or older B tab has the library open | That tab's next operation reads `meta['library']` first (inside its lock) and switches to the new database. Its in-memory list is replaced by the result of the operation, the same refresh a save from another tab causes today. |
| A **pre-A** tab (today's app, step 1, step 2) is open during or after the migration | It never looks at `memoir.library`. Before the commit it keeps writing the old record, and the retire step picks that up. After the retire step it sees an empty library and writes only what it saves (3.7). Step-1 builds take no lock, so the migration never assumes the old record stood still while it copied: the retire/import step is the safety net, not the lock. |
| A tab loses the Web Lock mid-save (browser quirk) | Each save is one transaction on `memoirs`/`assets` keyed by id; the worst case is last writer wins on one memoir, resolved by `mergeDraftForSave` against the stored record as today. |

### 3.6 Retire, inbox and imports

After the commit the old record is a **sentinel** and the old builds' later writes are collected as
**inbox** snapshots. This is the part that can lose data if it is sloppy, so it is written as explicit rules.

Keys in `memoir.client` / store `archive` (all unknown to old builds, so they never touch them):

| Key | Meaning | Lifetime |
|---|---|---|
| `memoir.archive` | live record. A sentinel, or whatever an old build last wrote | forever |
| `memoir.archive.pre-v4` | copy of the live record at the first retire | until C |
| `memoir.archive.inbox.<uuid>` | one snapshot of an old build's write. **Append-only: a key is never overwritten** | until its import has committed |

The sentinel is `{version: 3, updatedAt, memoirs: [<notice memoir>], fallbackRevision: <copied from the old
record>, v4: {migrationId, at}}`. The notice memoir is one valid memoir (3.7) that tells the person to
update; it carries a reserved id so imports can recognise and ignore it. To pass every shipped `parseMemoir` it
needs one asset (a tiny placeholder image data URL), one section referencing it, and the usual required
strings; it carries no `sealedUntil` and no user text. An old build that saves simply carries it along.

**Every run, in this order** (under the lock/lease, off the save path: at app start after the library has
loaded, on window focus, and from an idle callback, coalesced; never inside `save`):

1. **Finish what is pending, always first.**
   - If `pre-v4` exists and `imports.preV4` is not `done`, import it (below), then set `done`.
   - For every `inbox.<uuid>` key present, import it; delete that key only after the import's last
     transaction has committed.
   Pending is therefore defined by what is *present* (keys, and `preV4 !== done`), not by whether the
   sentinel exists. A crash at any point is repeated from here.
2. **Peek at the live record.** One `get`. If it is a sentinel (`v4.migrationId` present and the notice
   memoir is its only memoir), stop. If it is missing: see Delete all across builds (3.11). Otherwise an
   old build wrote it.
3. **Collect it, in one transaction in `memoir.client`:** re-`get` the live record; if it is still not a
   sentinel, `put` a copy at `memoir.archive.pre-v4` (only if that key does not exist) or at a fresh
   `memoir.archive.inbox.<uuid>`, **and** `put` the sentinel at `memoir.archive`. Same transaction, so the
   live value is never without a copy. Then go to step 1.
4. Also collect the localStorage keys `memoir.archive.v2` and `.v1` the same way (a pre-A build that fell
   back to localStorage), skipping a revision already applied.

**Import rules** (`importSnapshot`). `mergeLibrary` is **not** called: it throws on any invalid incoming
memoir, which would block the whole import forever. The decision rules are reused; the function is new.

1. Split the snapshot with the P1a reader. Unreadable records and sealed envelopes that fail closed go to
   `salvage` first (deterministic key, so a repeat adds nothing).
2. For each readable memoir X, in batches of about 25, one transaction each, idempotent:
   - **Watermark.** If `X.updatedAt <= meta['library'].clearedAt`, do not import. Hold the whole snapshot
     (leave its inbox key, record it in `imports.held`) and open the notice `old-held`: "Memoir found N
     memoirs that were on this device before you deleted everything, because an older version was still
     open. Add them back, or remove them?" Neither is the default and nothing happens until the person
     answers. This stops a stale step-1 tab from resurrecting a deleted diary, and still never loses a
     deliberate restore done in an old build.
   - **Formerly duplicate id.** If `X.id` appears in `imports.renamed`: if X's content fingerprint equals a
     recorded one, it is that memoir, ignore it; otherwise **add it as a new memoir under a fresh id**
     (and append to `renamed`). Never replace anything on such an id.
   - **Tombstone.** If a tombstone exists for the id with `updatedAt >= X.updatedAt`, skip. If X is newer
     than the tombstone it was edited after the delete: add it back (an edit is never discarded).
   - **Existing record E.** None: add. `X.updatedAt > E.updatedAt`: replace, **except** fields the writer
     could not have known: take the writer stamp from the envelope (`writer.fields`, 3.9); every top-level
     field of E that is not in that list and is absent from X is copied from E. No stamp means "knows only
     the step-1 fields". `<=`: ignore.
   - **The notice memoir** (reserved id) is ignored.
3. **Deletions are never inferred.** A deletion in an old build looks like an id missing from a snapshot.
   Compare the snapshot's ids with `imports.base` (the previous snapshot's `id -> updatedAt`, initially the
   migration source). An id that was in the base, is missing now, and whose record here has not changed since
   (`updatedAt <=` the base's) is a *candidate*. Candidates open the notice `old-removed`: "An older version
   of Memoir no longer lists N memoirs. Remove them here too?" with Keep as the default. Remove writes
   tombstones. Then `base := ` this snapshot. A stale tab that simply never saw a newer memoir does not
   produce candidates, because the base only contains what was seen before.
4. Mark progress in the last batch's transaction. The format gate (3.7) disables all of this when the
   library has a newer `format`.

**Privacy of deleted memoirs.** A memoir deleted here still sits inside `pre-v4`, inbox keys not yet
imported, and possibly `salvage`. `remove(id)` therefore appends the id to `imports.scrub`. An idle task
rewrites those records without the ids (one record per transaction, at most daily, only while the app is
open) and clears the list. Until it has run, and until C, a deleted memoir can exist in the safety copy; the
Settings privacy line says so plainly ("Memoirs you delete can stay in a safety copy for up to 90 days.
Delete all clears every copy at once."). Delete all clears every copy immediately.

**Release C's content check** (replaces any count check). C may delete `pre-v4` only when all of these hold:
(a) no `inbox.*` key exists and `imports.held` is empty and no notice is open; (b) for every readable
`id@updatedAt` in `pre-v4`, the new library has that id with `updatedAt >=`, or a tombstone with `>=`, or the
id appears in `renamed` with a content match; (c) a backup was made after the migration committed
(`lastBackupAt` or `lastBackupAttemptAt` later than `committed.at`); (d) at least 90 days since the commit.
If (c) is missing, wait 180 days and only then proceed on (a), (b), (d). C keeps the sentinel and keeps
collecting inbox snapshots forever (one tiny read per run); it only stops *importing `pre-v4`*.

**Re-check at retire.** When step 3 copies the live record, compute its fingerprint and compare with the
migration's `SourceFingerprint`. Equal means nothing was written since the migration read it, so the import
of `pre-v4` has nothing new and is verified rather than repeated; not equal means it is a real snapshot and
is imported normally.

### 3.7 Old builds and rollback

What each build sees after migration. This is the rollback story.

| Build | Reads | Writes | After migration |
|---|---|---|---|
| A, B (new) | `memoir.library` | `memoir.library` | Normal. A cannot start a migration but fully uses a migrated library. |
| Step 2 plus P1a, and the feature batch | old record (a sentinel) | old record, verbatim for what it does not know | Shows only the notice memoir: a valid memoir titled "Update Memoir to see your library" with a body that says the library is safe and an update is needed. Anything the person saves lands in `memoir.archive` and the imports collect it. Unknown fields survive, so a later import keeps them. |
| Step 2 without P1a, current master | old record (a sentinel) | old record, every memoir through its own `parseMemoir` | Same view. Whatever it saves reaches the imports with fields stripped; the writer stamp is absent, so the import keeps the new library's values for every field it cannot be sure the writer knew. |
| Step 1 | old record (a sentinel) | old record, whole list, no lock | Same view. If its tab still holds the old library in memory, its next save rewrites that whole list into `memoir.archive`: the watermark, tombstones, base comparison and `held` rules in 3.6 apply, so a deleted diary is not resurrected and nothing is lost. |
| A build that opens `memoir.library` at a higher `format` than it knows | n/a | refuses | Read-only with "This library was made by a newer Memoir. Update the app." **The same gate disables retire, inbox imports and migration**, so an old A cannot disturb a newer layout. |

Consequences, stated plainly:

- **The supported rollback is B to A.** A is the same code as B with migration disabled, so a library that
  already migrated keeps working, and one that has not stays in the old format. **The rollback script
  refuses any target older than A once B is live** (3.8). Rolling back below A anyway cannot destroy data
  (the library is in the new database, the old record is a sentinel, writes are imported), but it looks like
  an empty diary with one notice, and updating again brings everything back.
- **No thin mirror.** Rollback below A shows the notice memoir, not the library (decided). The notice memoir
  is a real, valid memoir in the old format, so every shipped build displays it and none flags damage.
- **Fields an old build cannot represent** are protected from step 2 plus P1a onward by the pass-through
  (3.9). For builds without it, the import falls back on the writer stamp: a field the stamp does not list,
  and that the incoming memoir lacks, is taken from the new record. A sealed memoir is protected twice: the
  sealed envelope (3.10) means no shipped build shows it, and if an old build re-saves it the envelope is
  carried verbatim as an unreadable record.
- The sentinel replaces a real library in the old key, so it must never be written by a build that has not
  committed (3.5 steps 1 to 5). A test pins this order.

### 3.8 Release sequence

Same spirit as `18-two-step-deploy.md`: each step is deployable alone, each has a proven way back. The
first steps exist only because today's builds strip fields on save; they are needed whether or not the new
layout ever ships.

| # | Release | Contains | Rollback target | Then wait |
|---|---|---|---|---|
| 1 | **Step 1** (live) | as in docs 18 | previous | none |
| 2 | **Step 2 plus P1a** ("step 2.5") | Step 2, with the storage-path pass-through and writer stamp (3.9). If step 2 is already deployed, P1a ships right after it as 2.5 | step 1 for step 2; step 2 for 2.5 | at least 2 weeks on the web and one native release, so stale tabs and old installs are gone (no telemetry exists, so the wait is fixed) |
| 3 | **Feature batch** | The features waiting on master (seals, feeling, names, own words and the rest), **the sealed envelope** (3.10: storage, backup format, restore fail-closed), **P1b** (an honest "value too large" error that offers save-to-file, and a nudge to back up when the old record passes about 100 MiB) | **step 2 plus P1a** | the same wait |
| 4 | **A** (reader) | The new store, read and write, sentinel/inbox/imports code, `updateArchive` shim, Delete all (3.11), backup/restore adapted, quota check. `MIGRATE = false`. New installs still use the old record | release 3 (nothing migrated, so nothing to understand) | two weeks on the web, one store release on native |
| 5 | **B** (writer) | Flip `MIGRATE = true`, progress banner, the hidden debug page results checked beforehand. New installs start in the new layout. **Add the version id of A to `release-floor.json`** | **A**, enforced | until it has proved itself |
| 6 | **UI refactor** | Summaries and lazy photos (4.3) | B | none |
| 7 | **C** (retire) | Delete `pre-v4` when the content check in 3.6 passes (at least 90 days, 180 without a post-migration backup) | B | none |

**Rollback script (m14).** Docs 18 has the undo as a one-statement PowerShell command. Replace it with
`npm run rollback:web -- <versionId>` which reads `release-floor.json` (`{ "floorVersionId": "...",
"since": "..." }`, committed by release 5), runs `npx wrangler deployments list`, and refuses (with the
message "This version is older than the rollback floor. Older versions cannot show a migrated library.")
any target listed before the floor. Before B ships the file is empty and the script allows everything.

What can ship together: P1a with step 2; P1b and the sealed envelope with the feature batch; the new fake
IDB and the new store code with each other (not wired until A); the UI refactor with C. What must **not**
ship together: A and B (otherwise the rollback target of B is not in the field), B and the UI refactor (one
change at a time while data is moving), P1a and the feature batch (the whole point of the wait).

Native apps cannot be rolled back by us, only superseded. Ship A and B in separate store releases, B only
after the web has run B for a while and never to a platform that has not received A. The device
measurements from the debug page (phase 5d) are in hand before B ships.

The web rollback itself is the same Cloudflare rollback as step 2. Write the version id of each release
down before deploying the next, exactly as docs 18 asks for step 1.

### 3.9 P1a spec: the storage-path pass-through

Goal: a build with P1a never drops anything it did not change, in any record, and never shows a record it
cannot judge. It lives in a **new module used only by the storage path** (`app/src/memoir/stored-records.ts`),
**not** in the shared `parseMemoir` (`packages/memoir-core/schema.mjs`), because `parseMemoir` also feeds
`.memoir` import and export, slides, the HTML export and `mergeLibrary`, where unknown data must be dropped.

*Reading.* `readStoredRecord(raw)` returns `{ memoir, raw }` or `null` (unreadable):

1. If `raw` has a `sealed` key it is a sealed envelope: validate per 3.10; failure means unreadable.
2. Else `memoir = parseMemoir(raw)`. `null` means unreadable. So **the set of readable and unreadable
   records is exactly today's**, apart from the next rule.
3. **Seals fail closed.** If `'sealedUntil' in raw` and `normalizeDay(raw.sealedUntil)` is `null` (a value a
   newer build wrote that this build cannot interpret), the record is unreadable and is kept verbatim. It
   is never shown, and its title is hidden by `describeUnreadable` as today. A memoir whose seal this build
   cannot read must not open.

*Writing.* Inside `updateIndexedArchive`, `updateLocalArchive` and the legacy local writers, the output
array is built by `toStoredRecord(next, rawById)` instead of using `next` as is, where `rawById` holds the
raw records read in the same transaction (by id, because `updateMemoir` returns spread copies and a
`WeakMap` would not survive). For a memoir with an input raw `R` and `baseline = parseMemoir(R)`:

- An **untouched memoir** (same object, or deep-equal to `baseline`) is written as `R` itself, byte for byte.
- An **edited memoir** is `R` with each known top-level field replaced by the edited value **only if that
  field differs from `baseline`**, deleted if the edit cleared it, and **left as in `R` otherwise**.
  Unknown top-level keys of `R` are kept. This one rule covers three cases: a field the build does not
  know, a known field with a value this build rejected (a newer `feeling` word, a `dayDate` in a future
  format), and a field this build would have cut (names over 20 or 60 characters, own words over 280, audio
  over 9 MiB, an unusable link): **caps and rejections never silently drop data**; the raw value stays
  unless the person edited that very field.
- The same rule recurses into `assets[]` and `sections[]` (matched by `id`), `musicTrack` and
  `diagnostics` (matched by position in the object): unknown keys inside them survive. A new asset or
  section has no `R` and is written as is.
- A memoir with no raw (new) is written as the edited `Memoir`.
- The envelope is `{version: 3, updatedAt, memoirs, fallbackRevision, writer: {build, fields}}` where
  `fields` is the constant list of top-level memoir fields this build knows (`KNOWN_MEMOIR_FIELDS`, checked
  by a test against the `Memoir` type) and `build` is the package version. Builds without P1a drop the stamp
  when they rewrite the record, which is how an importer knows "no stamp" (3.6).

*Tests.* A corpus test: for several thousand generated and fixture records, `readStoredRecord` accepts
exactly what `parseMemoir` accepts (plus the seal rule). Round trips: an untouched save leaves every raw
record deep-equal; editing the title keeps unknown, rejected and capped fields; editing a capped field
replaces only that field; sealed and unreadable records survive any save; a save by a step-1 fixture
afterwards still reads everything the stamp-less path needs. The behaviour for `.memoir` import/export and
`mergeLibrary` is asserted unchanged.

### 3.10 The sealed envelope

Goal: a sealed memoir must not be displayable by **any build that exists today**, including a rollback. All
shipped builds keep an invalid record verbatim and never show it, and `describeUnreadable` already hides the
title of a record whose top-level `sealedUntil` is in the future. So a sealed memoir is stored as a record
that no shipped `parseMemoir` accepts:

```ts
type SealedEnvelope = {
  id: string
  createdAt: string
  updatedAt: string
  sealedUntil: string                       // YYYY-MM-DD, equal to the value inside
  sealed: { v: 1; memoir: Record<string, unknown> }   // the complete memoir exactly as it would be stored unsealed
}
```

There is **no top-level `title`, `summary`, `assets` or `sections`**, so `parseMemoir` returns `null`
(`title === null`) in every build. Old builds count it as one unreadable record ("1 memoir couldn't be
read") and keep it untouched on every save; its seal line, not its title, is what they print.

- **When.** Any memoir with a valid `sealedUntil` is stored as an envelope, whether the day is in the future
  or has passed. It stays an envelope until the person clears the seal, which writes it plainly. New
  builds unwrap on read always; whether it is *shown* is still decided by `isSealed(memoir, today)`.
- **Validation (read).** `sealed.v === 1`; `parseMemoir(sealed.memoir)` is non-null; its `id`, `createdAt`,
  `updatedAt` and `sealedUntil` equal the top-level ones. Anything else is unreadable and kept verbatim, and
  because top-level `sealedUntil` may be present its title is still hidden. Fails closed.
- **Where it applies.** The old format (`memoir.archive`, the localStorage fallback, `pre-v4`, inbox keys)
  uses the envelope. In `memoir.library` the `memoirs` record holds the plain body, because no old build
  reads that database, but its `body` never leaves the new database except through backup, where the same
  envelope is used.
- **Backup format.** A file that contains a sealed memoir stores it as the envelope and sets the manifest
  `version` to `2`; a file without one stays `1`. Today's readers refuse version 2 with "This backup was made
  with a different version of Memoir and can't be restored here", which is the fail-closed behaviour: an old
  build can never restore (and so never open) a sealed memoir. Restore in new builds reads versions 1 and
  2. `memoirCount` and the per-memoir JSON keep their meaning.
- **Not covered:** the single `.memoir` export of one sealed memoir is a separate path (it already refuses
  to name or reveal the title); phase S checks that it remains so.

### 3.11 Delete all and the pending-clear marker

Old Delete all (today): clear the store, put the marker as receipt, remove the localStorage keys. The old
v1 marker is `v1:<uuid>` in `memoir.archive.pending-clear`. An old build replays it by deleting only
`memoir.archive` and `memoir.archive.corrupt` and removing the marker, so it would leave the new library,
`pre-v4` and the inbox keys untouched: a privacy failure if the new layout reused it. So:

- **The new layout has its own marker** `memoir.library.pending-clear` in localStorage with value
  `v2:<uuid>`, a key no old build reads or removes. Never reuse `v1:`.
- **Intent first, in the database.** Step 1 of a Delete all is one transaction in `memoir.library` that puts
  `meta['clear-intent'] = {marker, at}`. If that cannot be written, the Delete all fails with the usual
  message and nothing has changed. localStorage then holds the `v2:` marker too when it is available (it
  covers the case where IndexedDB cannot open at all, as today). **A missing localStorage is no longer a
  problem**: the intent in `meta` is the marker.
- **Then, in this order:** (2) one transaction in `memoir.client`: `clear()` the **whole** store (live record,
  `pre-v4`, every inbox key, corrupt copy, old receipts) and `put` a **fresh sentinel** (empty except for the
  notice memoir) so old builds see a valid empty library; (3) one transaction in `memoir.library`: `clear`
  `memoirs`, `assets`, `salvage`, `tombstones`, `imports`, `notices`; keep `meta['library']` with
  `authoritative: true`, set `clearedAt = now`, reset `stats`, set `meta['clear-receipt'] = {marker}` and
  delete `meta['clear-intent']`; (4) remove the localStorage archive keys, the old v1 key family and the v2
  marker.
- **Replay.** On every open, a present `clear-intent` (or a `v2:` marker without a matching receipt) is
  completed from step 2. Each step is idempotent. Any crash point therefore ends in a fully cleared state.
- **Fresh B installs write a sentinel** when they create the library, and set `sentinelAt`. So the old key
  is present in every healthy B state: after a clean new-layout Delete all, after a fresh install, after
  migration.
- **Delete all in an older build** (step 1, step 2, current master) clears `memoir.client` only, because it
  does not know the new database. The next A/B run sees the live record **missing**. It raises the notice
  `old-delete-all` **only if** all of these hold: `sentinelAt` is set, there is no `clear-receipt` newer than
  `sentinelAt`, and `memoir.client` existed before this run (an `onupgradeneeded` that created it means the
  database was removed wholesale, which is not an old Delete all: write a sentinel quietly). A v1 marker
  found in localStorage is treated as the same notice and is **never replayed into the new library**.
- **The notice** (copy to be reviewed): "An older version of Memoir cleared its copy of your library. Your
  memoirs are still here. Remove them from this device too?" Buttons: **Keep** (default, focused), **Back up
  first**, **Remove all**. Keep writes the sentinel back and removes the v1 marker; Remove all runs the new
  Delete all above. Nothing happens without an answer.
- **Watermark.** `clearedAt` feeds the import rules in 3.6, so a stale tab cannot bring a cleared diary back.
- `PartialArchiveClearError` stays and covers "one database cleared, the other not".

### 3.12 Quota handling and early warning

- **Our own accounting.** `meta['library'].stats` is updated in each save transaction. It gives the library
  size on platforms where `estimate()` is missing or coarse, and Settings can show it ("365 memoirs, 41 MB").
- **Before a save**, estimate its cost as new asset bytes x 1.3. If `estimate()` is available and
  `quota - usage` is below that, refuse *before writing*, keep the draft, and say "There isn't room to save
  this on your device" with Back up and Free space buttons. Today's catch-all message is kept for unknown
  errors only. Where `estimate()` is missing (older iOS), rely on `QuotaExceededError`, which is handled
  the same way.
- **Map errors.** `QuotaExceededError` means out of space. Chrome's "value too large" (`UnknownError`,
  `DataError`) is a different case (P1b): it means the old layout's wall, and the message offers "Save this
  memoir to a file" instead of "free space".
- **Early warning** in Settings and as a quiet line on the Library screen: amber at 70% of quota or less than
  200 MB free, red at 90% or less than 50 MB. Never a modal. Wording says what to do: back up, remove old
  memoirs, or free space on the device. All of this copy goes through a copy review (docs 16 voice) before
  it ships.
- **Persistence.** `requestPersistentStorage()` stays after the first successful save. If the result is
  `denied`, the reminder below starts earlier.

### 3.13 Backup reminder

Rule: show a calm reminder when the library has changed since the last backup and
`now - max(lastBackupAt, lastBackupAttemptAt, library.createdAt) >= 30 days` (14 days when persistence was
denied). Settings shows it as a line under "Last backed up ...". The Library screen shows a dismissible chip;
dismissing snoozes 7 days (`memoir.backup-snooze.v1` in localStorage). It is never a dialog and never
blocks. Two details found in the code:

- On phones the share sheet cannot confirm a save, so `runLibraryBackup` in `backup-flow.ts` does not call
  `recordBackup` when `shareSheet` is true, and "Last backed up" stays "Not backed up" forever. Record
  `memoir.last-backup-attempt.v1` on share-sheet delivery and let the reminder use it, with the text "You
  last shared a backup 12 days ago".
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
  notices: Notice[]
  mode: 'v4' | 'legacy' | 'localStorage'
  indexedDbUnavailable?: true
  readOnly?: 'newer-format'
}
type MemoirSummary = Omit<Memoir, 'assets' | 'sections' | 'musicTrack'> & {
  assets: Array<Omit<Asset, 'dataUrl'>>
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
  answerNotice(kind: Notice['kind'], answer: 'keep' | 'remove' | 'add'): Promise<LibraryReport>
  clear(): Promise<void>
}
```

Transaction boundary for `save`: one `readwrite` over `meta`, `memoirs`, `assets`, `tombstones` inside the Web
Lock: (1) replay a clear intent, (2) `get` the current `MemoirRecord`, (3) run the merge (4.2) against its
body, (4) `put` the record with `rev + 1`, written through the P1a pass-through rules, (5) `put` only asset
records that do not exist, `delete` those no longer referenced, (6) update `stats` and `lastWrite`,
(7) `delete` any tombstone for this id (a save after a delete is a deliberate new write). `remove` is one
transaction too: check `updatedAt` still matches (today's "This memoir changed. Review it before
deleting."), delete the record and its asset range, put a tombstone, append the id to `imports.scrub`.

### 4.2 How the rest adapts

| Piece | Change |
|---|---|
| `mergeDraftForSave` (`document.ts`) | **Needs a real change, not just a note.** It compares fields with `JSON.stringify`, treats `assets` as one field, and ends with `parseMemoir(merged)`, which rejects an asset without a `dataUrl`. In `save`, run it on *placeholder-ised* copies of `draft`, `base` and `stored`: replace every asset's and the audio's data string with `asset:<id>:<size>` (a non-empty string, so `parseMemoir` passes, and two assets are equal exactly when `id` and `size` match). After the merge, any asset whose data still starts with `asset:` is unchanged (keep its existing record); any other has real data from the draft and becomes a new asset record. Tests: two tabs editing different fields of one memoir, one tab adding a photo while the other edits text, a photo removed in one tab. |
| Backup (`runLibraryBackup`) | Read with `library.each()` (one memoir in memory at a time) instead of one array. `createLibraryBackup` already packs per memoir; make it accept an async iterable. Sealed memoirs go in as envelopes with manifest version 2 (3.10). The whole-ZIP-in-memory step (`new Uint8Array(await file.arrayBuffer())`) is a separate limit and is listed in risks. |
| Restore | `merge()` loads only `{id, updatedAt}` for existing records; it loads a full existing memoir only when `updatedAt` is equal and `sameContent` is needed. `readLibraryBackup` still validates the whole file before anything is written, so `mergeLibrary`'s throw on an invalid memoir cannot trigger mid-way (it stays used here, unchanged, for restore). Each incoming memoir is written in its own transaction (a restore that fails half way keeps what it wrote; restore never deletes, so that is safe). Duplicate ids in a backup use the existing "add under a new id" rule. The no-change "wrote" result stays. |
| Delete all and marker | 3.11. |
| Search, Year, Month book, On this day | Use summaries. Search fields (`title`, `summary`, `notes`, `people`, `places`, `ownWords`, `feeling`, `sealedUntil`) are all in `MemoirSummary`. Month book export and the reel load memoirs one at a time with `load(id)`. The day colour hook (`useDayColour`) keys its cache by `id:size`, and uses `MemoirRecord.swatches` when present. |
| `storage-health.ts` | Add `readHeadroom()`, `classifyQuota(usage, quota)` and the reminder rule. Existing exports unchanged. |
| `App.tsx` | `commitArchive` has four call sites (save, delete, import one, restore). Move them to `save`, `remove`, `save`, `merge`. State holds `MemoirSummary[]`; Reader and Editor call `load(id)` on open. Notices show in Settings and as a quiet Library banner. |

### 4.3 Memory

Today the app holds every photo of every memoir (about 1 MB per 10-photo memoir; 0.37 GB at 365). Target:
the list holds summaries (about 9 KB each, 9 MB at 1000). Cards load a cover lazily through
`loadAsset`, through a small LRU cache (about 60 images). A thumbnail (`kind: 'thumb'`, about 240 px) is
generated lazily in the UI phase, the first time a cover is shown, never during migration. The open memoir
is the only one with all its photos loaded. The edit history keeps snapshots of the open memoir only.

### 4.4 Order of work in the UI

Do the memory refactor after B, not with it. While the library is still in the old record there is no gain,
and changing storage and the whole state model together makes any bug unattributable.

## 5. Testing

### 5.1 Fake IndexedDB that can fail, and a conformance suite

The test fake in `storage.test.ts` (`memoryIndexedDb`) is single-store, single-database and unversioned. Move
it to `app/src/test-support/fake-idb.ts` and extend it. It is the **in-house** fake because the migration
needs deterministic crash points that no library offers. To keep it honest, a **conformance suite** runs the
same operations against three implementations and requires identical results: the in-house fake,
`fake-indexeddb` (added as a dev dependency, not used for fault injection) and real headless Chrome (the
page-and-POST approach of `measure.mjs`, with the suite bundled for the browser). Anything the in-house fake
does differently from Chrome is a bug in the fake.

Features: several databases and versions, `onupgradeneeded` (with the "created now" signal), key paths
including arrays, indexes, `getAll` with ranges, cursors, structured-clone semantics and a byte budget, and
real transaction atomicity (stage writes, drop them on abort). Failure injection:

| Knob | Simulates |
|---|---|
| `failOpen`, `failReadKey`, `failNextWrite`, `abortNextWrite` | Already in the fake. |
| `quotaBytes` | `QuotaExceededError` on the put that crosses it, aborting the transaction. |
| `maxValueBytes` | Chrome's 127 MiB wall (`UnknownError`), so the old layout's failure has a regression test. |
| `crashAfterCommit(n)` and `crashBeforeCommit(n)` | Power loss: from that point every call rejects and no later transaction commits. The test then "restarts" (new module state, same data) and loads. Counted across **both** databases. |
| `dropConnection()` | Safari closing connections after backgrounding: fires `close` on live connections. |
| `failOn({db, store, op, nth})` | `onerror` on the nth request of a kind, with and without `preventDefault`. |
| `versionError` | Opening a database at a lower version than it holds, to pin 1.1 item 3. |
| Fake `navigator.locks`, `navigator.storage.estimate`, `localStorage` | Locks absent and present; estimate absent; quota and usage numbers; `setItem` throwing. |

### 5.2 Unit tests (node:test, like the rest)

- P1a and the sealed envelope: the corpus and round-trip tests in 3.9 and 3.10, plus the fail-closed cases
  (`sealedUntil` unreadable, envelope with a mismatched id, envelope with a sealed memoir whose own seal
  differs).
- Codec: stored body to `Memoir` and back is the identity for every field, including `feeling`,
  `sealedUntil`, `people`, `places`, `ownWords`, audio, unknown fields, empty optional fields;
  `dayKey === memoirDay(body)`.
- Save: one transaction; unchanged assets not rewritten; removed assets deleted with the record; `rev`
  increments; two interleaved saves of different memoirs both survive; the placeholder merge in 4.2 for the
  three cases there; a failed put leaves the previous record and assets exactly as before.
- Remove: tombstone and scrub entry written; stale `updatedAt` refuses; remove then restore of an older
  backup does not resurrect it.
- **Migration crash sweep:** run the whole migration with `crashBeforeCommit(k)` and `crashAfterCommit(k)` for
  **every** k from 1 to the total transaction count, restart, finish, and assert after each: old record
  either untouched or a valid sentinel with a copy; `authoritative` implies all counts equal; final state
  equals an uninterrupted run. **Added cases:** (M3) after retire, wipe `memoir.library` and rerun: the
  source is `pre-v4` plus inbox keys, never the sentinel, and the library comes back; (M2) crash between the
  retire transaction and the end of the `pre-v4` import, then restart with the sentinel present: the import
  still runs and a later C check passes only after it did.
- **Inbox:** (M1) two old-build writes before any import: both inbox keys exist, neither is overwritten,
  both import; an unreadable record in a snapshot goes to `salvage` and does not block the rest; (M5) a
  deletion by an old build produces the `old-removed` notice and no deletion; a stale step-1 tab after a
  new-layout Delete all produces `old-held`, not a resurrected library; (M7) a library with duplicate ids,
  then a snapshot that edits one of them: added as new, nothing replaced.
- **Delete all (3.11):** every crash point; the v2 marker and the in-database intent; no localStorage; both
  databases and every key family; an old build's v1 Delete all raises `old-delete-all` and is never replayed
  into the new library; a clean new-layout Delete all and a fresh install raise nothing; `memoir.client`
  created by an upgrade raises nothing. Keep the existing clear-related tests for the old key.
- **Quota:** `quotaBytes` smaller than the migration at each batch: the unfinished copy is cleared in the
  same transaction as the authoritative check, the old record stays authoritative, retry after raising the
  budget finishes; no `estimate()` available.
- **Lease and connections:** a stalled run is fenced out of every batch; `dropConnection()` mid-migration
  reopens and finishes; attempt counter and back-off with the 2/3/4 thresholds.
- **Old-build pins (the guarantee in 3.7):** load the **current** `storage.ts`, the P1a build and the step-1
  `storage.ts` (vendored as a fixture from `origin/deploy/step-1`) against a database after migration;
  assert one notice memoir, no write to `memoir.library`, and that each build's first save leaves a record
  the imports take without losing, stripping or resurrecting anything.
- Storage health and reminder: thresholds, the share-sheet attempt record, snooze.

### 5.3 Migration fuzz: old loader against new loader

A seeded generator (seed printed on failure) builds old records: 0 to 60 memoirs; every optional field on or
off; unknown fields at every level; unreadable junk (no id, no assets, `null`, strings, wrong types, huge
strings); duplicate ids with the same and different content; sealed memoirs and envelopes; audio at the
size limit; version 2 and 3 envelopes and bare arrays; local fallback records that are newer and older; a
corrupt spare copy. For each:

1. `oracle = parseArchiveReport(old)` (today's loader).
2. Migrate, with a random crash point and a random quota, resuming until done.
3. `loadAll()` from the new layout.
4. Assert: the readable memoirs are identical (deep equal, raw against raw) as a set keyed by id, apart from
   the recorded renames; every unreadable raw value is in `salvage` or the old key; counts reported match;
   nothing is in the new layout that was not in the old one; running the migration again changes nothing
   (idempotent).

Run a few hundred seeds in CI and a few thousand on demand (`MEMOIR_FUZZ_SEEDS=5000`).

### 5.4 Browser rehearsal

Like the step-1 rehearsal, with real browsers (Chrome headless is already available, as the measurement
script shows). Script it with Playwright or the same raw-Chrome approach, using built copies of the app
served on the **same origin and port one after another** (IndexedDB is per origin):

1. Old app (step 2 build). Create 30 memoirs with photos, one with people, feeling and own words, one sealed,
   one deleted, make one backup.
2. Serve **step 2 plus P1a**. Save an edit. Reload. Every field of every memoir, the seal included, is
   unchanged (this is the release 2 check). Serve the old step 2 once more and confirm it strips the fields
   (a negative control, so the test cannot pass by accident).
3. Serve the **feature batch**. The sealed memoir is now an envelope. Serve step 2 plus P1a: it does not
   show the sealed memoir and keeps it.
4. Serve A. Open: library identical, no migration, no new database.
5. Serve B. Open: migration progress, library identical, `memoir.library` exists, the old key is a sentinel
   with one notice memoir.
6. Serve **A**. Open: library identical (rollback B to A). Add and edit a memoir. Run
   `npm run rollback:web` against a fake deployments list: it refuses a target older than A.
7. Serve **step 2 plus P1a** (below the floor). Open: the notice memoir only, no error. Save one memoir.
8. Serve B again: the library is back, plus the memoir from step 7, and the sealed memoir is still sealed.
9. Serve step 1 in a second tab that was opened before B and still holds the old library, delete one memoir
   there, save. Back in B: an `old-removed` notice, nothing deleted, nothing lost.
10. Delete all in B: both databases empty after reload; a crash drill (kill the tab in the middle with the
    DevTools protocol or a test hook) replays the intent. Then repeat step 9's stale tab: `old-held`, no
    resurrection.
11. Two tabs: tab 1 on the old build keeps editing while tab 2 on B migrates. Nothing is lost.
12. Repeat 5 and 6 once with quota forced low (`Storage.overrideQuotaForOrigin` in the DevTools protocol).

Repeat 5 and 6 in the Electron build (packaged, so `file://`), the Android emulator and the iOS Simulator
WebViews (docs 15 acceptance), each with their own origin.

## 6. Risks

| Risk | Why it matters | Answer |
|---|---|---|
| A bug in migration or import | A wrongly verified copy plus a retired old record is permanent loss. | The old record is copied to `pre-v4` before it is replaced and kept at least 90 days, and C deletes only after a content check, no pending import and a backup. Verification compares raw data, per batch. The crash sweep, the inbox tests and the fuzz run before A ships. |
| Old builds strip fields and show seals | Rollback or a stale tab opens a sealed memoir and loses names and feelings. | Release 2 (P1a) and release 3 (envelope) come first, with a wait. Until then the writer stamp protects what it can in the imports. |
| No telemetry | We cannot know when stale builds are gone. | Fixed waits; the sentinel and the inbox stay forever. |
| Electron packaged app uses `file://` | Chromium may treat `file://` as an opaque origin: `navigator.locks` can be unavailable and `estimate()` can differ. The library itself is per `file://` origin and does not depend on the server port; only the dev mode (`http://`) has another origin, which is a separate library. | Check `navigator.locks`, `estimate()` and IndexedDB on the packaged build in phase 5d. If locks are missing, the lease path is the normal path there. |
| iOS WKWebView memory and quota | Not measured; no 127 MiB wall known, so a very large old record may be loadable only once. Safari drops connections in the background and may have no Web Locks (iOS 15.0 to 15.3) or `estimate()`. | The hidden debug page measures on devices before B. Per-batch verify and release, the attempt back-off, connection `close` handling, the lease and a quota path that relies on `QuotaExceededError`. |
| Backup file held in memory | `runLibraryBackup` holds the whole ZIP as one `Uint8Array`; the ZIP32 limit is 4 GiB. Large libraries may not back up on phones. | Not part of the layout change; stream to disk in a later task. |
| `estimate()` is approximate or missing | Early warnings may be wrong. | Own `stats` as the second source; warnings use the larger of the two ratios. |
| Two databases cannot share a transaction | The one place a crash can leave them disagreeing. | The commit is one transaction in the new database; collecting the old record is one transaction in the old database; pending work is defined by what is present; both orders are covered by the crash sweep. |
| Safety copies keep deleted memoirs | A deleted memoir lives on in `pre-v4`, inbox keys and `salvage`. | The scrub task, a plain sentence in Settings, Delete all clears everything, C ends it. |
| Unknown future `format` | A downgrade writes into a layout it does not understand. | The `format` gate: read-only, no retire, no imports, no migration; with an update message. |
| Old restore of a new backup | A version 2 backup (sealed memoirs) is refused by old builds. | Intended (fail closed). The message is today's "made with a different version". |

## 7. Decisions and open questions

**Decided (owner, after review):**

- Rollback floor is A, enforced by the rollback script; below A shows one valid notice memoir instead of a
  thin mirror.
- Delete all in an older build: ask, Keep is the default, with a Back up first button.
- Release C only after at least 90 days with the content check, no pending imports and a post-migration
  backup; otherwise 180 days.
- Photos as data URLs with an `encoding` field. Thumbnails are generated lazily in the UI phase.
- Duplicate ids are renamed and mapped in imports. No squeeze mode in the first release.
- Fake IDB: in-house for fault injection, plus a conformance suite against `fake-indexeddb` (dev dependency)
  and real headless Chrome.
- Separate native store releases for A and B. Device measurements come from a hidden in-app debug page,
  before B. All new messages get a copy review.

**Still open:**

1. **`old-held` has no default** (add back or remove). Is "no default, nothing happens until answered" right,
   or should "remove" be the default because the person chose Delete all?
2. **Privacy of safety copies:** is "scrub within a day, plus a plain sentence" enough, or should deleting a
   memoir also be allowed to rewrite `pre-v4` immediately (slower, bigger write)?
3. **Wait lengths** in 3.8 (two weeks web, one native release) are guesses without telemetry. Longer?
4. **P1a placement:** inside step 2 if step 2 has not been deployed yet, or always as a separate 2.5?
5. **Backup version 2** makes old builds refuse the whole file when any memoir is sealed. Acceptable, or
   should sealed memoirs be left out of an old-compatible file with a warning?
6. **The notice memoir's wording**, the Delete all notice and all quota and reminder copy need the review
   already decided.

## 8. Phased task list

Each phase is one builder plus one reviewer, with its own tests. Nothing is user-visible until the release
it is listed under. "Start now" means no other phase must finish first.

| # | Phase | Output | Depends on | Ships in | Start |
|---|---|---|---|---|---|
| 0 | This design and `tools/storage-measure` | docs/19, script | none | none | done |
| P1a | **Storage-path pass-through** and writer stamp (3.9) | `stored-records.ts`, wiring in `updateIndexedArchive`, `updateLocalArchive`, local writers; corpus and round-trip tests | none | release 2 | **now** |
| P1b | **Honest save error** and backup nudge | "value too large" mapped separately from quota, "save this memoir to a file" action, nudge at about 100 MiB; tests with a `maxValueBytes` fake | none (benefits from 2b) | release 3 | **now** |
| S | **Sealed envelope** (3.10) | storage codec, backup version 2 and restore fail-closed, `.memoir` export check, tests | P1a (shares the reader) | release 3 | spec now, build after P1a |
| 2a | **Fake IDB, structure** | `test-support/fake-idb.ts`: multi-database, versions, key paths, indexes, ranges, cursors, atomicity; existing storage tests moved onto it | none | none | **now** |
| 2b | **Fake IDB, failure knobs** | quota, max value, crash before/after commit across databases, dropped connections, failOn, fake locks and estimate | 2a | none | **now** (after 2a) |
| 2c | **Conformance suite** | same operations against the fake, `fake-indexeddb` and headless Chrome | 2a | none | after 2a |
| 3a | **Store: types, codec, open, format gate** | `library-store.ts`: database, record types in 3.2, stored body to `Memoir` and back, `format` gate, `close` handling | P1a (reader), 2a | none | spec now, build with 2a |
| 3b | **Store: list, load, save, remove** | `list`, `load`, `loadAsset`, `save` (4.1 transaction, 4.2 placeholder merge), `remove` with tombstone and scrub entry, stats | 3a, 2b | none | wait |
| 3c | **Store: merge and each** | `merge()` for restore, `each()` for backup, salvage | 3b | none | wait |
| D | **Delete all** (3.11) | new marker and intent, both-database clear, fresh sentinel, replay, `old-delete-all` notice and answers; tests | 3b | none | wait |
| 4a | **Migration: copy, verify, commit** | source selection, batches with per-batch verify and release, commit, quota block and auto-clear, attempts and back-off; the **crash sweep** for these steps (including M3) | 3c, 2b | none | wait |
| 4b | **Retire, inbox, imports** | sentinel, append-only inbox, pending tracking, import rules (watermark, renames, tombstones, stamp merge), `old-removed` and `old-held` notices, scrub task; **old-build pins** with the step-1 fixture; the M1, M2, M5, M7 tests | 4a, D | none | wait |
| 4c | **Lease** | no-Web-Locks path with fencing and renewal; tests with fake locks absent | 4a | none | wait |
| 4d | **Migration fuzz** | the generator and the old-against-new comparison in 5.3 | 4a, 4b | none | wait |
| 5a | **Facade** | `storage.ts` chooses legacy or v4 per `meta`; `updateArchive` shim; `MIGRATE` switch | 4b | A | wait |
| 5b | **Backup and restore** | `each()` backup, per-memoir `merge()`, async-iterable `createLibraryBackup` | 5a, S | A | wait |
| 5c | **Quota and reminder** | 3.12 and 3.13 in `storage-health.ts` and Settings, with the copy review | 5a | A | wait |
| 5d | **Hidden debug page** | an in-app page (not linked) that runs the measurements, `navigator.locks` and `estimate()` checks, and the value-size wall on the device and prints the result | none (reuses the `measure.mjs` logic) | A | **now** (small) |
| 6 | **Release A** | Build, rehearsal steps 4 and the older ones, deploy, record the A version id | 5a to 5d | A | wait |
| 7 | **Release B** | Flip `MIGRATE`, progress banner, `release-floor.json` and `rollback:web` script, full rehearsal 5 to 12 including Electron and both WebViews; device numbers from 5d reviewed | 6 plus its waiting time | B | wait |
| 8a | **Summaries in state** | `App.tsx` holds `MemoirSummary[]`; Reader and Editor `load(id)` | 7 | UI refactor | wait |
| 8b | **Lazy photos** | `loadAsset`, LRU, lazy thumbnails; Year, Month book, search on summaries | 8a | UI refactor | wait |
| 9 | **Release C** | `pre-v4` removal with the content check in 3.6 | 7 plus its waiting time | C | wait |

Can start now: **P1a, P1b, 2a (then 2b), 5d**, and the specs for S and 3a. Smallest useful path: P1a and P1b
now (P1a stops field stripping for every build from then on, P1b stops the live wall from being mistaken for
"no space"), then S, then 2a to 5d in order, then release A, then B.
