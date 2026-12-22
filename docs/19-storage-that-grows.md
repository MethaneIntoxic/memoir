# Storage that grows

Status: design only. No app behaviour changes in this document. Follows `17-true-diary-plan.md` section 3
("Make it safe") and keeps the property that `18-two-step-deploy.md` exists to protect: the live app can
be rolled back to an older build without losing or corrupting what the newer build wrote. (That file lives
on the `deploy/step-1` branch, `git show origin/deploy/step-1:docs/18-two-step-deploy.md`, not on
`master`; every change this document asks of it has to be made there too.)

The library lives only on the device. There is no server copy. A storage bug is permanent loss of someone's
diary, so every choice below is judged first on "can this lose a memoir?" and only second on speed.

Revision 3 (after two reviews; the last review of the design, later reviews are on code). Revision 2 added
a release order that fixes the old builds first (3.8), the pass-through and sealed-envelope specs (3.9,
3.10), an append-only inbox with tracked pending imports (3.6), a Delete all that cannot be undone or
half-done by an older build (3.11), and a split phase list (section 8). Revision 3 adds deletion detection
that cannot name the wrong memoir (3.6), a per-record writer stamp, Delete all that behaves correctly
before a library has migrated (3.11), the rollback floor from the feature batch on (3.8), the tightened
pass-through rules and the explicit sealed-envelope formats (3.9, 3.10), and the final decisions (7).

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
  memoir. A stale tab or a rollback is enough. **P1a** (a storage-path pass-through, 3.9), shipped inside
  step 2, stops that for every build from then on. Sealed memoirs get a **sealed envelope** (3.10) so no
  shipped build can ever show one.
- **Rollback floor = release A**, a build that reads and writes the new layout but is not allowed to start a
  migration. The migrating release B differs from A by one switch. Rolling back from B to A is a no-op for
  data. The rollback script refuses anything older than A once B is live, and anything older than
  step 2 with P1a from the feature batch on. An older build that is nevertheless running sees one valid
  "notice" memoir and an otherwise empty library, and nothing it writes is lost (3.7).
- **Release order** (3.8): step 1 (live), step 2 with P1a and S1 inside it, a 4-week wait on the web, the
  feature batch with the sealed envelope and P1b, A, wait, B (gated per device), UI refactor, C. A and B
  must not ship together.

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
- on a failed IndexedDB write, falls back to writing the library into localStorage, and that fallback
  writes only the memoirs plus the unreadable records found *in localStorage*: unreadable records held in
  IndexedDB are left out of it.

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
WKWebView was not measured (the in-app debug page of phase 5d exists to measure it; it has been built and run on Chrome only, see Results (Chrome headless)). Structured clone of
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

**Lock note for 4a and 5a.** Web Locks are not reentrant, and every old-record helper in `storage.ts`
(`readArchiveWithReport`, `updateArchive`, the clear) takes the `memoir.archive` lock itself. A migration or
a facade step that touches both layouts under one lock needs a lock-held variant of those helpers (their
bodies without the lock request) first, or it deadlocks. `withLibraryLock` is documented the same way.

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
  source: Record<string, string>                    // id -> updatedAt of the migration source. Written once at migration, never replaced (deletion detection, 3.6)
  seen: Record<string, string[]>                    // id -> top-level field names the last old-side version of that record had (3.6 stamp rule)
  lastFallbackRevision?: string                     // last localStorage fallback applied
  renamed: Array<{ oldId: string; newId: string | null; updatedAt: string; key: string }>  // duplicate ids from migration; key = fingerprint of the normalised known fields; newId null = the one that kept the id
  held: Array<{ inboxKey: string; reason: 'older-than-clear'; count: number }>   // snapshots that were not imported, waiting for an answer
  scrub: string[]                                   // ids deleted here that may still sit in pre-v4/inbox/salvage (privacy, 3.6)
}

// meta['notices']  things Settings and the Library screen must ask the person, one record per kind
type Notice =
  | { kind: 'old-delete-all'; at: string; state: 'open' | 'kept' | 'removed' }
  | { kind: 'old-removed'; at: string; ids: string[]; state: 'open' | 'kept' | 'removed' }   // an older build no longer lists these
  | { kind: 'old-held'; at: string; count: number; state: 'open' | 'added' | 'removed' }
  | { kind: 'library-rebuilt'; at: string; from: string }   // "rebuilt from the copy of <date>; later changes may be missing" (3.5)
  | { kind: 'library-not-found'; at: string }
  | { kind: 'quota'; at: string; level: 'amber' | 'red' }

// meta['lease']  { holder: string; token: number; until: number }   only when navigator.locks is missing (3.5)
// meta['clear-intent']  { marker: string; at: string; mode: 'authoritative' | 'not-authoritative' }   written before a Delete all clears anything (3.11)
// meta['clear-receipt'] { marker: string; at: string }

// memoirs
type MemoirRecord = {
  id: string
  v: 1                            // record schema version
  rev: number                     // +1 on every write of this record
  updatedAt: string               // copy of body.updatedAt (index key)
  dayKey: string                  // memoirDay(body) when written, YYYY-MM-DD (index key)
  body: Record<string, unknown>   // the memoir exactly as stored in the old format (unknown fields, odd values, the
                                  // per-record writer stamp `_w` and all), unwrapped from a sealed envelope (3.10), with
                                  // every photo's and the audio's data string moved to `assets` and replaced by
                                  // { size, mime } (see StoredAsset)
  cover?: string                  // asset id for list cards
  swatches?: string[]             // cached day colours (derived, safe to drop)
  envelope?: { outer: Record<string, unknown>; inner: Record<string, unknown> }  // keys a later build kept around a sealed envelope (3.10), put back when the memoir leaves the library
}
type StoredAsset = { size: number; mime: string; key: string }  // replaces `dataUrl` inside body.assets[i] and body.musicTrack; `key` is the asset record's key (see below)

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

- **Asset keys are content-stable.** `StoredAsset` is `{ size, mime, key, hash }`: `key` is the asset
  record's key and `hash` is a fast synchronous hash of the kind and data (not `crypto.subtle`, which may not
  be awaited while a transaction is open). An object that was already in the stored memoir where a data
  string goes is kept inside `{ literal: ... }`, so only a reference the codec wrote counts as one. A photo's
  key is its entry id. The audio always has the content key `audio:<memoirId>#<hash>:<length>`, because it is
  replaced in place (one slot per memoir) and a plain key would hold different data from one save to the
  next. A voice note (`body.voiceNote`) is stored the same way, in its own slot `voice:<memoirId>#<hash>:<length>`,
  with kind `audio`. The schema also lets a memoir repeat an asset id with different data, and one key cannot hold both:
  when an id has more than one distinct data string in a body, every entry with that id uses the key
  `<id>#<hash>:<length>` and none uses the plain id. So a key never holds different data from one save to the
  next, whatever photos are added or removed. A save writes the asset records whose key is new or whose
  recorded `size`, `mime` or `hash` differs from the record stored at save time (a same-length replacement
  under one id is caught by the hash), writes all of them for a restore or import ('replace'), and deletes
  the keys that stored record had and the new body does not, in the same transaction. The save must hand the
  codec real data strings, not the `asset:` placeholders of 4.2, because the hash is taken over the data.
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
| not authoritative | a normal library | the live record. If `memoir.archive.pre-v4` or inbox keys exist as well (an old build saved over a sentinel, so the live record is only what that build wrote since), **one source**: `pre-v4`, then the inbox keys oldest first, then the live record, and the newest version of each id wins (a tie goes to the later one, the loser is kept in salvage). The notice `library-rebuilt` is raised, dated by the `pre-v4` copy (or the newest data when only inbox keys were merged). Otherwise a library that is authoritative on the first launch would be visibly incomplete until the import of 3.6 ran. |
| not authoritative | a **sentinel** | `memoir.archive.pre-v4` plus every `memoir.archive.inbox.*` key. **Never the sentinel.** This is the "new database was lost, old retire was kept" case; copying the sentinel would commit an empty authoritative library and leave the real data orphaned for C to delete. If the library is rebuilt from them, show the notice "Your library was rebuilt from the copy of <date of the copy>; later changes may be missing." (`library-rebuilt`). If neither exists, start empty and show "Your library wasn't found on this device. You can restore a backup." (`library-not-found`). |
| not authoritative | missing | empty library (fresh install in a B build; it writes a sentinel at creation). **`pre-v4` and the inbox are not a source here**, even if they exist: with no live record the usual cause is an old build's Delete all replay (it removes the live and spare-copy keys only), and the memoirs the person deleted must not come back. `imports.preV4` is then `ignored`. |

Preconditions: IndexedDB opens, the format gate passes, the quota pre-flight passes where `estimate()`
exists, and the attempt counter allows it (below). Everything runs under the Web Lock `memoir.archive`.
Without `navigator.locks` (iOS Safari 15.0 to 15.3, some WebViews, and possibly `file://` in the packaged
desktop app: to be checked, see risks) it uses the lease instead.

1. **Reconcile the old format first.** Run today's own `updateArchive` identity pass, which folds a newer
   localStorage fallback into the old IndexedDB record. This is existing, tested code, reused unchanged.
   It is a **whole-record write**, so it can itself hit the 127 MiB wall or a quota error. If it fails, do
   not stop: leave the localStorage keys where they are and import them as inbox snapshots in 3.6 step 4
   after the commit.
2. **Read.** One `get` of the source. Split it into readable memoirs and unreadable records with the P1a
   reader (3.9), which accepts and rejects exactly what `parseMemoir` does and additionally fails closed on
   sealed envelopes it cannot read. Work out `renamed` (duplicate ids). Record the `SourceFingerprint`,
   and write `imports.source` (id to `updatedAt`) and `imports.seen` (id to its top-level field names) once.
3. **Copy in batches.** Each batch is one `readwrite` transaction over `memoirs`, `assets`, `salvage`,
   `meta` of about 25 memoirs or 24 MB, whichever comes first. Inside the transaction it reads the lease
   (fencing: abort if the token is not ours, 3.5 lease) and `meta['library']` (abort if it became
   authoritative), writes the batch, and updates `meta['migration']`. Every put is keyed, so repeating a
   batch is harmless; on resume a memoir whose record already has the same `updatedAt` and asset sizes is
   skipped.
   - **Verify each batch as it is written**, in a short `readonly` transaction straight after: read the
     records and assets back, rebuild each stored memoir, and compare it with the source raw memoir
     **after unwrapping a sealed envelope** (3.10): `unwrap(source)` against the rebuilt body (step 4). Then drop that batch's source objects from memory (set the array slots to `undefined`)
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
and delete `meta['salvage-index']` and `meta['restored-copies']` (the unfinished copy is only a copy; the index
holds titles) and set `blocked: 'quota'` (plus a localStorage flag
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

**As built (4a)** (`library-migrate.ts`, `library-migrate.test.ts`; clarifications, the places where the build
chose, and what 4b, 4c and 5a pick up). Steps 1 to 5 above exist. Step 6 (retire) and the lease do not.

- *Shape.* `createLibraryMigration({store, locks, indexedDB, IDBKeyRange, localStorage, estimate, ...})` gives
  `migrate({retry?, signal?})` and `status()`. `migrate` resolves with `committed`, `skipped` (reasons:
  `authoritative`, `clear-pending`, `old-clear-pending`, `newer-format`, `unreadable-meta`, `unavailable`,
  `superseded`), `waiting {attempts, retryAfter}` or `blocked {reason, attempts, detail?}`. It rejects for what
  is not expected (a read that fails, a connection that keeps dropping); that run stays counted as unfinished.
- *One lock, no reentry.* `memoir.archive` is not reentrant, and today's `updateArchive` takes it. The run takes
  it once (`withLibraryLock`) and everything inside uses lock-held forms: `storage.ts` now exports
  `updateArchiveLockHeld` (the body `updateArchive` ran, which `updateArchive` still wraps in the lock) and
  `readArchiveWithReportLockHeld`; the old layout is read by the migration itself with plain, non-creating
  reads (a missing `memoir.client` is not created by looking); salvage goes through an internal
  `createLibrary({locks: null})`. A test installs the fake navigator as the page's own and asserts exactly one
  grant for a run with a reconcile pass in it. 4b must do the same: its retire runs from `onCommitted`, under
  this lock, or takes the lock itself after the migration returned, never inside.
- *The commit writes everything that is "after the commit" for the library, in the one transaction:*
  `meta['imports']` (so there is no moment where a library is authoritative and `imports` is missing; 4b treats
  a missing `imports` on an authoritative library as damage, never as `preV4: 'none'`), the
  `library-rebuilt` or `library-not-found` notice, `meta['library']` (`authoritative: true`, `origin`
  `migrated` or, for a missing source, `fresh`; `migrationId`; the stats) and `meta['migration'] = committed`.
  `meta['scrub']` (ids `remove` left while there was no `imports`) is merged into `imports.scrub` and deleted in
  that transaction. `imports.preV4` is `done`, with `preV4Fingerprint` (`fingerprintOldRecord` of the `pre-v4` record),
  when `memoir.archive.pre-v4` was part of the source (a sentinel source, or a live record with `pre-v4` beside it): it
  was read, copied and verified, so nothing of it is left to import. It is `ignored` when `pre-v4` exists but was not a
  source (no live record, see the table) and `none` when it does not exist; the retire step (4b) makes `pre-v4` later
  and sets it. 4a never writes `pending`.
- *No sentinel here.* 4a does not write the sentinel and does not set `sentinelAt`; `meta['library']` has neither
  after 4a. The seam is `onCommitted({migrationId, source, sourceKind, origin})`, called under the same lock
  after the mirrors are removed; an error in it is swallowed because the commit is durable, and the result says so:
  `retired: false` and `retireError` (the error's name) when the hook threw, `retired: true` when it finished, and
  `retired: false` with no error when there was no hook. 4b's retire (which must write the sentinel and `sentinelAt`
  in the order 3.11 gives) hangs there. **4b must also run at launch on any authoritative library with no
  `sentinelAt`, and be idempotent when the live record is already a sentinel**: the hook is not always reached (it
  failed, or the page was killed after the commit; a connection dropped under the commit step is handled, the
  repeated step finds the library authoritative with this run's `migrationId` and the run finishes as committed
  and calls it, but a library another run committed gives `skipped: 'authoritative'` and no call). `onProgress` and
  `onCommitted` run under the library lock and must not call anything that takes it. `fingerprintOldRecord(value,
  corrupt?)` is exported for 4b's re-check of the live record at retire time. The migration's reported `source` (in
  the result, in `CommittedInfo` and in `meta['migration']`) is that value for the live record and its spare copy
  (`memoir.archive.corrupt`: each value counts as unreadable and adds a `corrupt@<hash>` line to the `ids` hash, so a
  spare copy that changed is a change), even when `pre-v4` or inbox keys were part of the source; the `source` kept
  while the copy is under way (`meta['migration']` in `copying`) is of everything read, so a change of any container
  discards a half-made copy.
- *Fresh install.* A missing `memoir.archive` commits an empty authoritative library with `origin: 'fresh'` and
  creates nothing in `memoir.client`. Writing the sentinel at creation (the table above) is 4b's.
- *Source selection as built.* Reads `meta['library']`, the clear intent and receipt, and `meta['migration']`
  first, in one transaction, and writes nothing until the gates pass (an old build's v1 marker is the one
  exception: the empty, not authoritative `meta['library']` record the gate needs may be created). Gates, in
  order: a clear intent, or a v2 marker in localStorage without its receipt, gives `clear-pending`; a newer
  `format` or an unreadable record gives `newer-format` or `unreadable-meta`; an authoritative library gives
  `authoritative` (and removes the localStorage mirrors); an old build's unreplayed v1 marker gives
  `old-clear-pending`. A live record that is a sentinel is never the source: the source is `pre-v4` plus the
  inbox keys, and `library-rebuilt` carries the copy's date (`from`). `imports` emptied by Delete all is not a
  source and not a reason to skip: an authoritative library is `authoritative` before any of this, and a library
  lost after Delete all finds a sentinel with nothing behind it and says `library-not-found`.
- *Notice memoir.* A record with `NOTICE_MEMOIR_ID` is never copied, from any container (merge and each refuse it
  too). It stays in the fingerprint (`count`, `ids`), so an old build editing it shows up at the retire re-check.
- *Duplicate ids* (the rule step 2 only named). The first record of an id keeps it. A later record that is
  byte-identical (same canonical JSON) needs nothing. A later, different one gets a fresh id derived from the
  migration source (a deterministic uuid-shaped id, so a resume after a crash finds its own copy and a second
  device migrating the same file names it the same), is recorded in `imports.renamed` (`{oldId, newId, updatedAt,
  key}`; the keeper has `newId: null`). The keeper stays in the library under the id; the later records (the identical
  copy and the different one) are kept verbatim in `salvage` as `duplicate-id`. **Across containers** (pre-v4, inbox
  keys and live) the newer `updatedAt` of an id wins and an older copy is simply dropped; on a **tie** with
  different content the later container wins and the other version is kept verbatim in salvage as `duplicate-id`.
  A tie with identical content needs nothing.
- *Assets.* Photos use the entry's own id as the key. If the same id appears with different data in one memoir,
  every such entry gets a content key `<id>#<hash>:<length>`; identical data under one id is one record. Audio is
  always `audio:<memoirId>#<hash>:<length>`. Rerunning a batch writes the same keys, so there are no duplicates.
- *Salvage.* Unreadable records, the spare-copy values (`memoir.archive.corrupt`) and the originals above go
  through the 3c `salvage()` with their `source` (`idb:memoir.archive`, `pre-v4`, an inbox key). A record that
  carries a seal never shows a title in the index. Raw values are written verbatim and checked by
  `readSalvage`. A record that turned unreadable only inside a batch (a sealed envelope this build cannot open)
  is salvaged late, and the accounting equation (`readable = notice memoirs + identical copies + superseded copies + copied + late salvage`)
  is checked before the commit.
- *Verification.* Per batch: write transaction (with the guard that aborts if the library became authoritative
  or the migration id is not ours), then a short read-only transaction that rebuilds each memoir from the
  stored body and its assets and compares it **raw against raw** with the source (sealed memoirs through
  `oldFormatRecord`, so the exact envelope is rebuilt), then the batch's source slots are released. Final: id
  list, asset keys and salvage keys against the plan. Nothing awaits `crypto.subtle` or `estimate()` inside a
  transaction (they settle in later tasks).
- *Stats.* A copied memoir's numbers are `footprint()` (now exported from `library-ops.ts`), the same function
  saves use, so the first save after a migration moves exact numbers, not estimates. Salvage is not in the stats.
- *Attempts and back-off as built.* `startAttempt` first writes the localStorage mirror
  `memoir.migration.attempts.v1` (`{"v":1,"attempts":n,"at":iso,"id":migrationId}`; a bare number is read too), then
  one meta transaction sets `copying` with `attempts` and `lastAttemptAt`. The count used is the larger of the
  state and the mirror, so a lost `meta['migration']` still backs off. A run that finds `copying` resumes the same
  migration id. 2 unfinished attempts wait 1 day and 3 wait 3 days (counted from `lastAttemptAt`;
  `BACKOFF_DAYS`), and 4 or more is `blocked: 'memory'`, which also keeps the count in the mirror. A run
  that only waits, or skips, counts nothing. `retry: true` ("Try again") removes both mirrors and starts a new
  count. A source whose fingerprint changed between attempts discards the earlier copy in one transaction;
  nothing of it is mixed in. **What counts.** Only a run that was cut off mid-copy (the crash, the kill), or that
  failed for a storage reason (a transaction error, a lease that is not ours, a dropped connection that stays
  dropped), stays counted. A **caller abort** (`signal`) and a **`ClientTimeoutError`** (`memoir.client` did not
  answer in time) take their attempt back, in the mirror and in `meta['migration']` (best effort; if the
  write-back fails the attempt simply stays counted): neither says the run was killed, so neither moves the person
  toward `blocked: 'memory'`, and the copy so far stays for the next run. The time of the attempt goes back as well
  (`lastAttemptAt` and the mirror's `at` return to the previous attempt's), otherwise an abort would still cost a
  full back-off wait. **The accounting check** (every readable
  record placed, or counted as identical, older or the notice) is a different case: it can only fail when the data
  contradicts its own plan, and a second run reads the same data, so it does not count at all. It blocks at once
  with `reason: 'error'` and a `detail`, clears the copy, and "Try again" starts a new run (after an app update, say).
  The three `MigrationInconsistentError` throws (a record that read as a memoir and no longer does, a source slot
  released before it was copied, and the accounting) take that path.
- *Quota as built.* The pre-flight needs `quota - usage >= 2.2 x` the bytes of the plan (`QUOTA_FACTOR`);
  with no `estimate()` it is skipped. A short pre-flight, or a `QuotaExceededError` anywhere in the run, goes
  to one block routine: write the localStorage flag `memoir.migration.blocked.v1` first (`{"v":1,"reason":"quota",
  "at":iso}`), then one transaction that, only if the library is still not authoritative, clears `memoirs`,
  `assets`, `salvage`, `salvage-index`, `restored-copies` and sets `blocked: 'quota'`. If that transaction
  itself fails (a full disk), the flag stands: the next run finds it, clears the copy and blocks without trying
  to copy again, until the person presses Try again. A copy that became authoritative meanwhile is reported as
  `authoritative` and is never cleared. **Resumed runs.** The check counts only what is still to be written: a run
  that resumes a copy of the same plan (same fingerprint) subtracts the bytes of the entries already copied
  (`meta['migration'].copied`, a high-water mark that a cut-short attempt does not lower) and of the verbatim copies,
  because `usage` already holds them. Without it a resume could fail the check on its own earlier work, and the block
  would clear that work. A copy of a source that has **changed** since is stale: it is cleared (one guarded
  transaction) before the check, because it is in `usage` and would otherwise count against the room the new copy
  will really have. **A stale run.** The block-and-clear checks, inside its transaction, that
  `meta['migration']` still names the run that is blocking (a run that was replaced gets `skipped: 'superseded'` and
  writes nothing) and calls `fence(tx, 'block')`; a throw from `fence` is not "no room", it rejects the run.
- *`fence` (for 4c).* `fence(tx, 'start' | 'batch' | 'commit' | 'block')` is called inside the start, every batch
  and every salvage write (as `'batch'`; the salvage write is the 3c `salvage()` with a new optional
  `{inTransaction}` hook, which runs the migration's guard first in the same transaction), the block-and-clear
  (`'block'`) and the commit transaction; a throw aborts the transaction and counts as an unfinished attempt. A lease check reads
  `meta['lease']` there. With `locks: null` the run is unlocked and relies on `fence` and on the guard in each
  transaction (`authoritative`, migration id). 4c adds the lease itself and the `renew`.
- *Tests.* 77 tests on the fake IndexedDB: the cases above, and crash sweeps that cut every commit (before and
  after) and every localStorage write of a live source with junk, sealed, duplicate and audio records, a small
  single-batch source, the M3 sentinel source, a missing source, a localStorage fallback with reconcile, and a live
  record with `pre-v4`, inbox keys, a tie and a spare copy, plus every commit of a retry after a quota block. After every cut the old record is unchanged and an old build's own
  `readArchiveWithReport` reads it as before, an authoritative library is a whole one, and the rerun ends in the
  state of an uninterrupted run (and a second run writes nothing). The number of cut points is pinned per
  scenario. Every test page's reconcile pass is a
  test-only wrapper that records the fake's `epoch` before it calls `updateArchiveLockHeld` and, if the epoch moved
  when the call ends (a crash and a restart both move it), never returns: the pass swallows every error on purpose, so
  a dead page would otherwise carry on into the restarted browser. `storage.ts` needed no change, and the sweep of
  the localStorage-fallback scenario fails without the wrapper.
  A connection dropped under the commit step after the commit landed cannot be made in the fake (it cannot drop a
  connection after a commit completed and before the page hears of it); the repeated step finds the library
  authoritative with this run's `migrationId`, which the commit step treats as this run's own commit (the hook runs,
  the mirrors go, the result is `committed`), and tests set that state by hand.

*Open questions and notes for later phases.*

- *4b, `preV4` and the inbox.* When `pre-v4` was part of the source 4a sets `done` and `preV4Fingerprint`; 4b imports
  nothing from it. The inbox keys that were part of the source are still there and 4b will find them: importing one
  must be a no-op by the `source` and `seen` rules (the same `id` and `updatedAt` is already in the library), and
  its tests should say so. `ignored` (no live record, `pre-v4` exists) means the person's Delete all removed the
  live record and `pre-v4` must not be imported; the inbox keys in that case are **not** touched by 4a, and 4b must
  treat them as stale too (the suggested way is the `held` / `old-held` path of 3.6, so the person decides, or
  removing them with the rest of the old keys at the old-removed step).
- *4b, the edited notice memoir.* If an old build saved over the sentinel and the notice memoir was edited, 4a
  neither copies nor renames it; the retire re-check sees the changed fingerprint and 4b decides.
- *Memory.* The whole source is read in one `get` of the live key, as the plan says; a sentinel source has up to
  three containers (pre-v4 and inbox keys), and a live source with them one more, in memory at once before release
  begins. What is not copied (an older version of an id, the notice memoir) is released as soon as the plan is made,
  the spare-copy list is emptied once the plan holds its values, and each verbatim copy and each batch is released
  as it is written. The `memory` block exists for iOS kills, but the peak itself is one copy of the source; 5d's
  measurements should say whether it matters.
- *5a.* `clear.open()` (the replay of a Delete all) must run before `migrate()` on every launch, and nothing may
  open `memoir.client` before it; a pending clear is only refused by the migration, never finished by it. The
  facade also needs to decide what `blocked` and `waiting` show (the Settings lines are in 3.5; Try again is
  `migrate({retry: true})`), and `status()` is the read for it, with no lock.
- *4c.* The no-lock path has no mutual exclusion beyond `fence` and the per-transaction guard until the lease
  exists; `superseded` is what a run reports when another run changed its state under it.

**As built (4c)** (`library-lease.ts`; tests in `library-lease.test.ts` and, for the migration and the imports, at the end of
`library-migrate.test.ts` and `library-imports.test.ts`, plus no-locks variants of the crash sweeps in both). The lease of
the paragraph above, with fencing and renewal, wired in as the default `fence` of the migration and the imports when
`navigator.locks` is missing. Nothing changes where the Web Lock exists.

- *Which exclusion.* `selectExclusion({store, locks, lease})` is the one place that decides, and every module that takes
  the lock asks it: the Web Lock when there is a lock manager (`locks` given, or `navigator.locks`), else the lease. The
  migration and the imports decide when they are built, from `locks` (an option, or the global `navigator.locks`).
  **`locks: null` is "the caller excludes others already" and gets neither a lock nor a lease** (the imports' own
  internal library, a test that drives one step); only a missing lock manager means the lease. `lease` is an option for a
  test (its own clock) or `null` for none, and it is ignored when there is a lock manager. A `fence` option still wins
  over the lease's fence (the tests of 4a and 4b that pass their own are unchanged).
- *The record* is `meta['lease'] = {holder, token, until}`. `holder` is a fresh id per run (`crypto.randomUUID()`),
  `token` an integer that only goes up, `until` a millisecond time. `readLease` accepts only a whole record; anything else
  (a string, a missing holder, `until` that is NaN) is "no lease" and is taken over, with its `token` still counted when it
  is a number.
- *Taking it* is a compare-and-set in one `readwrite` transaction of `memoir.library`: read the record, refuse when it is
  live and another holder's (`LibraryLeaseBusyError`), else write `{holder: this run, token: stored token + 1, until:
  now + 2 minutes}`. A run takes it **twice at most, in two places**: `lease.run(fn)` claims it before `fn` reads anything
  (so two runs that start together are told apart at once, and the loser has read and planned nothing), and `fence`
  claims it inside the first write transaction when the run has none yet (a library that did not exist when the run began:
  the early claim cannot write a record to a library with no `meta['library']`, so it leaves that to the run's own gates;
  a Delete all that is pending, a newer format, no IndexedDB: the same). Any failure of the early claim except "busy" is
  therefore not an error of `run`.
- *Fencing* is `lease.fence(tx, step)`, called inside every transaction a run writes with: it reads the lease in that
  transaction and throws `LibraryLeaseLostError` unless holder and token are this run's, which aborts the transaction.
  It deliberately does **not** compare `until` with the clock: nobody has taken over, so nothing was lost, and a clock
  that moved must not stop the run that still is the holder. The migration's `guard` calls it after its own checks
  (`authoritative`, migration id) in every start, batch and commit transaction; the block-and-clear and the take-back of
  an attempt (new here, see below) call it too; the imports call it in every transaction that writes the library, as in 4b.
- *Renewal* is the same call: a fence that passes pushes `until` to the clock plus two minutes in the same transaction
  (it refuses a record that is released, `until: 0`: a straggler write of a finished run does not bring the lease back, and
  the run stops counting as the holder, `held()` is null, *before* the release is written),
  so the batches and steps of a run keep it alive and cost no extra commit. A stretch of a run with no transaction (building
  the plan of a very large source, hashing) is covered only by those 2 minutes; the next fence of a run that was taken
  over meanwhile aborts it, and a run that was not taken over just renews. (5d's device numbers should say whether any
  plan on a phone takes that long.)
- *Release* is one more small transaction at the end of `run`, with `{clearing: true}` so that a Delete all that began
  meanwhile does not keep the lease: it sets `until: 0` and **keeps the record**, so a token is never reused; and only when
  the record is still this run's (a run that was taken over from leaves the new holder's record alone). A crash leaves
  the lease where it was; it expires, and the next run takes it over with the next token.
- *The clock, and the cap.* The lease is compared with the device clock, which every tab of the profile shares. An
  honest lease is never more than 2 minutes ahead of its writer's clock, so one further ahead than
  `LEASE_MAX_AHEAD_MS` (**2 minutes 30 seconds**) can only come from a clock that has been set back since, or from damage,
  and **counts as expired**: a lease must not lock the library for a day (or for ever, `until: 1e18`) because the clock
  moved. A clock that moves forward makes a live lease look expired early; the takeover that follows is safe, because the
  old holder is fenced at its next transaction. So the clock decides only who may *try* to take over; fencing is what keeps
  two runs from writing. A lease that is exactly `LEASE_MAX_AHEAD_MS` ahead is live, one millisecond more is not.
- *Not reentrant, and one lease per page.* `lease.run` queues behind another `run` of the same page, as the Web Lock does
  (an abort of the signal while queued leaves the queue as it was), so calling an operation from inside another one waits for
  it for ever: the lock-held forms are the way in. Every module built over one database shares one lease
  (`libraryLeaseFor(store)`: it is kept per IndexedDB factory, `store.database()`, not per `LibraryStore` object, so the
  migration and the imports share it even if 5a builds them over two store objects; a store without `database()`, a test's
  stand-in, is told apart by itself), which is what lets the imports' `onCommitted` (the retire, called from the migration's own
  run) use the migration's lease with no lease of its own and no second claim: a migration with its retire is one run, one
  token. A test pins it, and one pins that a `migrate()` and an `imports.run()` started together on a page run one after the
  other.
- *Outcomes.* A run that finds another holder, or is taken over from, returns **`{result: 'skipped', reason: 'superseded'}`**
  (a new `ImportsSkipReason`, an old `MigrationSkipReason`); the loser of two runs that started together sees `superseded`,
  or `authoritative` when the winner had already committed. A stale run's attempt stays counted (it did not finish). A
  Delete all that begins in the middle of a run (it cannot with the Web Lock, which makes it wait) ends the run as
  `skipped: 'clear-pending'` instead of rejecting with `LibraryClearPendingError`. **`imports.onCommitted()` returns its
  outcome** (`{result: 'done'}` or `{result: 'skipped', reason}`, `ImportsHookOutcome`), and the migration reads it: a retire
  that was stopped (the lease went to another run: `superseded`; a Delete all began: `clear-pending`) is `retired: false`
  with the reason as `retireError`, not `retired: true` as before (the hook used to swallow the stop). A hook that returns
  nothing is finished, as it was (`CommittedHookResult`).
- *`library.remove` is fenced.* It takes a new optional fifth argument `{inTransaction(tx)}` (`RemoveOptions`), run first inside
  the removal's transaction like `salvage`'s; `answerOldRemoved` passes the imports' fence (`'answer'`). With that, every
  write of the migration and the imports to `memoir.library` is fenced; the ones that are not are `ensureMeta` at the very
  start of a migration (it only ever creates the record, idempotently) and the localStorage mirrors. `forgiveAttempt`'s write was
  unfenced and now calls the fence (a stale run cannot take back an attempt; the call is best effort and its failure is swallowed).
  **A stale run no longer leaves the localStorage quota flag behind** (4a wrote it before the guarded transaction found the run
  was superseded, and the next run took it for its own and blocked): the flag now carries a random nonce of the run that set it
  (`{v: 1, reason, at, id}`; not the migration id, because a run that takes over continues the same migration), and a run takes
  back **only a flag that still carries its own nonce** (and puts back the one it replaced, a flag an earlier run left): a live
  run that set its own flag in between keeps it. A bare flag with no id (an older build's) is no run's to take back.
- *What is not leased, and how it is ordered against a run (decided here: the spec is silent).* Ordinary saves, restores
  (`merge`), Delete all and the old layout take no lease; without Web Locks they take nothing, as before. The safe option is to
  **not make saves wait for a run**: a save is one transaction keyed by id, a run's batch re-reads each record it is about to
  replace or add inside its own transaction and plans again if it moved (`Replan`), so a save between two batches is neither
  lost nor stopped (a test saves between two batches of a run and checks both, the statistics included), and a save never
  fails with "busy" because some other tab is tidying up. Delete all is ordered the same way, by its intent: from the intent
  until the replay has finished every write transaction of the library refuses (`LibraryClearPendingError`), which now ends a
  run as `clear-pending`. The one gap that left, **a Delete all that finishes between a batch's plan and its write**, is
  closed here: a batch's plan records `clearedAt` and the write plans again when it moved (the old memoirs are then held by the
  watermark, 3.6, and the person is asked). **The same stop for Add:** the answer to a held snapshot ignores the watermark on
  purpose (the person said Add), but only for the watermark the answer began with: when `clearedAt` has moved since (a Delete
  all in the middle of it), the run stops as `clear-pending` instead of planning again, so memoirs the person has just deleted
  are not added to the cleared library.
  **The old layout's writes are guarded, not fenced** (the review of 4c found that without it a Delete all could be undone):
  they are in `memoir.client`, a database the lease cannot be read in, so every transaction that writes there (the retire's
  sentinel and inbox keys, the collect of a localStorage fallback and its `fallbackRevision`, the deletion of an inbox key, the
  scrub of `pre-v4` and of a held snapshot, `dropHeldFromPreV4`) first checks, **in the same transaction**, that the live record
  is still the sentinel the operation saw when it began (its `v4.at`; a Delete all writes a fresh one), that the `v2:`
  pending-clear marker in localStorage is still what it was then (a Delete all that began since has set a new one), and that
  the older build's pending-clear marker is not there; otherwise the operation stops as `clear-pending` (a fresh sentinel, or a new
  marker: a Delete all), `old-clear-pending` (the older build's marker) or **`sentinel-changed`** (the live record is no sentinel
  any more) and writes nothing. The operation's own sentinel writes update what it expects. The scrub of a held
  snapshot also checks in the transaction that its source key still holds what it read, so it cannot write a key a Delete all
  removed under a new name. An older build's overwrite of the sentinel (or its Delete all wiping the key) counts as a change too, with its own reason: **5a
  must show `sentinel-changed` as "try again" (run again soon, say nothing to the person), never as "Delete all pending"**; the
  next run retires the new record as usual. What is still unguarded: **the migration's reconcile pass**
  (`updateArchiveLockHeld`, 3.5 step 1) is one more old-layout write that no check can sit in, because it is `storage.ts`'s own
  transaction (it asks `assertNoClearPending` before it, not in it). A Delete all in the one transaction's lifetime could be
  undone by it with a record it rewrote from a localStorage fallback; the window is a single transaction, and the next
  Delete all or the retire's collect finds the record as a sentinel or an older build's write and handles it as any other.
  It stays unfixed here (judgment call: moving the check into `storage.ts` is a change to the live save path).
  **A precondition for 5a: saves, restore and merge stay on the old layout until the migration commits.** The library is
  not the person's copy before that. `library.save` and `library.merge` now refuse a library that is not authoritative
  (`LibraryNotAuthoritativeError`, nothing written), so a facade that routes a save to the library early fails loudly
  instead of writing a second copy that the commit would not know about.
  **For 5b (restore): a restore must stay on the old layout until the commit.** Before it, `library.merge` refuses with
  `LibraryNotAuthoritativeError`, with nothing written (the check is in each step's transaction). Done in 5b (see As built (5b)).
- *The cost.* A run takes and releases the lease even when it finds nothing to do (a launch-time `imports.run()`): two small
  commits. It could not know before reading, and a run that read first and claimed at its first write could plan against a
  state that a run that finished in between had already changed. Where the library does not exist yet the claim is part of the
  first write, so the run costs one commit more than with the lock instead of two.
- *Tests.* 11 new in the two review rounds (1179 before, 1190 after, in the app suite; the 73 of the first round included): the review items below, and `seeded()` in `library-clear.test.ts` now makes its not-authoritative copy authoritative while it saves and turns it back (saves refuse the other kind). `library-lease.test.ts` (21): take, renew, release, token,
  expiry, the cap and its edges, a damaged record, fence after takeover (the transaction is aborted and nothing it wrote stays),
  release leaving a new holder's record alone, a released lease not coming back through a late fence, the queue (order, abort
  while queued with an explicit "first started" wait instead of a timer, a run asked from inside one), the
  one-lease-per-database sharing, and `selectExclusion` / `withExclusion` in all combinations. Migration (16 more, with no
  `navigator.locks`): two runs together (one commits, the other is `superseded`, or `authoritative` when it looked late), a stale run
  whose lease expired mid-run and was taken over (stops before its next batch writes, the rival's token stays), renewal keeping a
  run of 90 seconds a batch alive for several leases (a rival is told `superseded` at every batch), a crash that leaves the
  lease (refused while live, taken over once expired, next token), clock skew (a table: expired, a lease ahead, at the allowance,
  past it, a day, a thousand years, released), a damaged record, tokens going up across killed runs, the block-and-clear and the
  take-back of a stale run, a Delete all in the middle of a run, a save beside a live lease, "locks present: no lease record
  at all", the quota flag carrying a nonce of its run, two real runs of one migration id (the stale one leaves the live one's flag alone), and a replaced flag being put back. Imports (16): two runs together, a stale run (fenced out after the rival took over, finished by the next run from
  the key that was left), `remove` and `answerOldRemoved` fenced (a fence that throws leaves the memoir, the notice and the
  tombstones as they were; also through a real lease held by another page), a save between two batches, Delete all in the
  middle of a run, Delete all finishing between a plan and its write, the migration and the retire sharing one token, and a
  migrate and an imports run on one page queueing, and the review's five: a scrub whose held snapshot a Delete all took
  (refused in its own transaction; nothing is left after the Delete all), the collect-local variant (a fresh sentinel is not
  accepted), the same refusal for a pending-clear marker that appeared meanwhile, Add stopping when the watermark moved, and
  `onCommitted` reporting a lost lease as `retired: false` / `superseded`, and `sentinel-changed` for an older build's overwrite. `library-ops.test.ts` has one more: save and merge
  refusing a library that is not authoritative. **Sweeps with the lease:** four migration scenarios (junk/sealed/duplicate/audio
  in batches of 2, one batch, the sentinel source, the localStorage fallback with its reconcile) and seven import scenarios (the
  launch-time retire, inbox keys with replace/add/notice/junk, held snapshots, the localStorage fallback, the scrub, old-held Add,
  old-removed Remove) are cut before and after every commit and every localStorage write exactly as with the lock. The lease adds
  commits (+1 for the migration scenarios, whose library does not exist yet, +2 for the imports ones: the claim and the
  release), pinned per scenario; a cut that leaves the lease held is taken over after the test clock passes it; the end state is
  compared **without `meta['lease']`** (its token counts the runs, not what they wrote), and the final state still has the lease
  released. A page that has died with the browser must not carry on into the restarted one (the library's `step` repeats a step
  once on a dropped connection, which would claim a lease there): the test pages of these sweeps get an IndexedDB factory that
  opens nothing after the epoch that made them has moved. The 77 + 93 earlier migration and import tests, sweeps included, pass with their
  expectations unchanged (only the `page()` and `everything()` helpers of the two files were extended). Mutation checks: a fence that does not throw fails seven tests, `remove` without its hook two, the `clearedAt` guard one, the
  old-layout check three, the Add stop one, and the flag's nonce check two and its put-back one.
- *Open questions, for 5a and 5d.* (1) The lease is not renewed in a stretch of a run that has no transaction (see Renewal); 5d
  should say whether any plan or hash on a device takes longer than a lease. (2) `selectExclusion` is decided when a module is built;
  the facade builds them once, so a `navigator.locks` that appears later is not seen (it never does). (3) The packaged desktop
  app on `file://` (risks) may take this path for every run: check `navigator.locks` there in 5d. (4) A facade that wants
  Delete all to *win* over a run instead of waiting for its next write would have to steal the lease (not built: the intent
  already stops every write, and a steal would make `open()`, which runs at every launch, take a lease from a run in another tab).
  (5) `status()` still reads without a lease: a banner can show a migration that another tab is running; `superseded` is what
  a second tab's `migrate()` says, and 5a should not show it as a problem.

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
4. **Collect the localStorage keys** `memoir.archive.v2` and `.v1` (a pre-A build that fell back to
   localStorage, or a failed reconcile in 3.5 step 1) the same way: `put` an inbox key, and only after that
   transaction has committed **remove the localStorage key**. A crash in between collects it twice, which is
   harmless (imports are idempotent), and a revision already applied (`imports.lastFallbackRevision`) is
   skipped. The revision of what was collected is also written into the sentinel's `fallbackRevision`, so an
   old build cannot prefer a stale fallback over the sentinel.

**Import rules** (`importSnapshot`). `mergeLibrary` is **not** called: it throws on any invalid incoming
memoir, which would block the whole import forever. The decision rules are reused; the function is new.

1. Split the snapshot with the P1a reader. Unreadable records and sealed envelopes that fail closed go to
   `salvage` first (deterministic key, so a repeat adds nothing). Envelopes are unwrapped (3.10).
2. For each readable memoir X, in batches of about 25, one transaction each, idempotent:
   - **Watermark.** If `X.updatedAt <= meta['library'].clearedAt`, do not import. Hold the whole snapshot
     (leave its inbox key, record it in `imports.held`) and open the notice `old-held`: "Memoir found N
     memoirs that were on this device before you deleted everything, because an older version was still
     open. Add them back, or remove them?" There is no default and nothing happens until the person
     answers; closing the notice decides nothing and it comes back later. A new Delete all clears held
     snapshots. This stops a stale step-1 tab from resurrecting a deleted diary, and still never loses a
     deliberate restore done in an old build.
   - **Formerly duplicate id.** If `X.id` appears in `imports.renamed`: match first on `id` plus
     `updatedAt`, then on the fingerprint of X's normalised known fields. A match is that memoir: ignore
     it. No match: **add X as a new memoir under a fresh id** (and append to `renamed`). Never replace
     anything on such an id.
   - **The notice memoir** (reserved id): ignored while it is unchanged. If an old build edited it (its
     `updatedAt` or content differs from the original), import it as a **new memoir under a fresh id**, so
     nothing the person typed is lost.
   - **Tombstone.** If a tombstone exists for the id with `updatedAt >= X.updatedAt`, skip. If X is newer
     than the tombstone it was edited after the delete: add it back (an edit is never discarded).
     This is the rule for **automatic** imports (the inbox, the old list). A restore the person asked for
     (`merge(incoming, { tombstones: 'ignore' })`, 4.2) does **not** apply it: a person restoring their own
     backup expects the memoirs they deleted since to come back, and skipping them would be a recovery
     regression against today's restore, which brings everything in the file back. It counts what it brought
     back (`restoredDeleted`) and deletes the tombstone it passed. The default of `merge` is `'respect'`, so
     only the restore flow, which says so, gets the other behaviour.
   - **Existing record E.** None: add. `X.updatedAt <= E.updatedAt`: ignore. Newer: replace, building the
     new record with the **P1a recursion, X as the edited value and E as `R`**, so unknown keys nested
     inside assets, sections and musicTrack survive too. A top-level field of E that is **absent from X** is
     kept unless the absence is a deliberate clear:
     - X carries a per-record stamp `_w` (3.9) and the field is in `_w.fields`: the writer knew the field,
       so the absence is real; delete it.
     - X has no stamp (written by a build without P1a, whose `parseMemoir` drops what it does not know):
       the absence counts as a deliberate clear **only if the previous old-side version of that record had
       the field** (`imports.seen[id]`), and only for fields a stamp-less build can have meant to clear
       (the step 1 field set). Anything else is kept from E.
     After importing, `imports.seen[id]` is set to the top-level field names of X.
3. **Deletions are never inferred, and the comparison must not mix lineages.** An old build's deletion
   looks like an id missing from a snapshot. After the retire step an old build starts from the sentinel, so
   its snapshots hold only the notice memoir and its own new work; against the migration source every id
   would look deleted. The rules:
   - **A snapshot that contains the notice memoir's id has an empty base.** It came from the sentinel's
     lineage. It produces no candidates, ever.
   - **A snapshot without the notice id** came from the old library's lineage (a stale tab that still holds
     the pre-migration list). It is compared **only with `imports.source`** (the migration source ids),
     and **only if it shares at least one id with it**; a snapshot sharing none is a different lineage and
     produces no candidates.
   - **The base is never replaced by a snapshot** (no `base := snapshot`). `imports.source` is written once.
   - **Candidates** are source ids that are missing from the snapshot, still present here with
     `updatedAt <=` the source's, and **not tombstoned and not in `imports.scrub`** (already deleted here).
     **A memoir with a seal is never one:** a build from before seals cannot read its envelope, so its list
     never had it (found by the 5.4 rehearsal). A sealed memoir deleted in an old tab therefore stays here.
   - Candidates open the notice `old-removed`: "An older version of Memoir no longer lists N memoirs.
     Remove them here too?" with Keep as the default and the titles listed (never the title of a sealed
     memoir). Remove writes tombstones for exactly the listed ids.
   - An old build's Delete all is not a deletion by this rule: it wipes `memoir.client` (including
     `pre-v4` and any inbox keys, which is accepted: the person asked for deletion) and is handled by the
     `old-delete-all` notice (3.11). If the person then saves in the same old build, its snapshot has no
     notice id and shares no id with the source, so it produces no `old-removed` candidates; a stale
     full-list tab elsewhere that saves does share ids and does.
4. Mark progress in the last batch's transaction. The format gate (3.7) disables all of this when the
   library has a newer `format`.

**Privacy of deleted memoirs.** A memoir deleted here can still sit in `pre-v4`, in a held snapshot, and in
`salvage`. `remove(id)` therefore appends the id to `imports.scrub`, and an idle task (the next idle
moment while the app is open, then daily) removes it:

- `pre-v4`: rewritten **in place** in one transaction (an atomic `put` of the same record without those
  ids; no copy is needed).
- `salvage`: the matching records are deleted in one transaction, and the same transaction removes their entries
  from `meta['salvage-index']` (the summary list `list()` and `listSalvage()` read; it holds titles, so it must
  never outlive the records it describes).
- Held snapshots: written as a **new** inbox key without the ids, then the old key is deleted. Inbox keys
  are never overwritten, so the scrub never edits one.
- Pending inbox keys are not scrubbed. They are imported first; the tombstone keeps the deleted id out, and
  the key is then deleted.
- **Held snapshots are scrubbed for the tombstoned ids they contain, not only for the ids that were on the list when the memoir was
  deleted.** When an import keeps a copy in `memoir.client` (a snapshot held whole, or `pre-v4`, which is never deleted), every id
  in it that has a tombstone in the library is put on `imports.scrub` in the transaction that marks the snapshot done, so the next
  scrub rewrites the key. Without this a stale tab that writes a list again after the memoir was removed (and after the first scrub
  released the id) leaves the removed memoir's text in a held inbox key for good. The "retire still owed" guard of the scrub (see
  "Fuzz sweep after 5d") stays: a retire that is verified against the migration is not imported, so nothing would list the ids.
  The same holds for a copy that is held without being imported (a stale localStorage copy, a stale inbox key or an ignored `pre-v4`,
  reason `stale-source`): its ids go on the list in the transaction that holds it (`withBuried`, the one place for the rule).
- **A removed renamed copy counts too.** An old copy has it under its old id, which the keeper still uses, so it is the copy's library id
  that goes on the list, and the scrub finds the record through its `renamed` entry: by its fingerprint, or by its time when an older
  build dropped a field it did not know (the import knows it the same way). Not by time when an entry that stays has the same time. The
  edited notice memoir is found by the id its copy has in the library, whatever the edit. *Limit:* once the first scrub has deleted the verbatim
  original from salvage, a copy that differs from the keeper only in a field this build does not know cannot be told apart, and stays.

**Where `remove` puts the id (3b).** `meta['imports']` is written by 4a at migration (`source` once, `preV4`),
so `remove` never creates it. If `imports` exists, the id is appended to `imports.scrub`. If it does not, the
id is appended to `meta['scrub']` (a plain `string[]`, no duplicates). The rule for 4a: when it creates
`imports`, it moves every id in `meta['scrub']` into `imports.scrub` and deletes `meta['scrub']` in the same
transaction, and it must not treat the absence of `imports` as `preV4: 'none'`. The scrub task reads
`imports.scrub` and `meta['scrub']` together. A save after a delete clears the tombstone but leaves the id in
the scrub list; scrubbing old copies of it stays right.

The Settings privacy line says it plainly: "Memoirs you delete can stay in a safety copy until Memoir
tidies up, usually within a day. Delete all clears every copy now." Delete all clears every copy at once.

**Release C's content check** (replaces any count check). C may delete `pre-v4` only when all of these hold:
(a) no `inbox.*` key exists and `imports.held` is empty and no notice is open; (b) for every readable
`id@updatedAt` in `pre-v4`, the new library has that id with `updatedAt >=`, or a tombstone with `>=`, or the
id appears in `renamed` with a match; (b2) **every unreadable raw value in `pre-v4` is present in
`salvage`** (by its deterministic key); (c) a backup was made after the migration committed
(`lastBackupAt` or `lastBackupAttemptAt` later than `committed.at`); (d) at least 90 days since the commit.
If (c) is missing, wait 180 days and only then proceed on (a), (b), (b2), (d). C keeps the sentinel and
keeps collecting inbox snapshots forever (one tiny read per run); it only stops *importing `pre-v4`*.

**Re-check at retire.** When step 3 copies the live record, compute its fingerprint and compare with the
migration's `SourceFingerprint`. Equal means nothing was written since the migration read it, so the import
of `pre-v4` has nothing new and is verified rather than repeated; not equal means it is a real snapshot and
is imported normally.

**As built (4b)** (`library-imports.ts`, `library-imports.test.ts`, the vendored builds under `old-builds/`;
clarifications, the places where the build chose, and what 4c, 4d and 5a pick up). Storage layer only: no
notice is shown and nothing calls this yet.

- *Shape.* `createLibraryImports({store, locks, indexedDB, IDBKeyRange, localStorage, now, today, build, fence,
  ...})` gives `run({signal?})`, `onCommitted()`, `scrub()`, `answerOldHeld('add' | 'remove')`,
  `answerOldRemoved('keep' | 'remove')` and `contentCheck()`. `run` resolves `done {retire, snapshots,
  localCollected, totals}` or `skipped {reason}` (the migration's reasons, plus `damaged`). The gates are the ones
  of 3.5 and 3.11: a newer format, a clear intent or a v2 marker without its receipt, a v1 marker (`old-clear-pending`:
  a sentinel written now would be wiped by the replay), a library that is not authoritative, and a missing `imports`
  record, which on a migrated library is `damaged` and touches nothing. On a fresh-origin library that no migration
  ever committed (the facade's `ensure`) the first run creates `imports`, merging `meta['scrub']`.
- *Retire is `onCommitted` plus a launch-time check.* `onCommitted()` is the migration's seam: the first look at the
  live record, under the migration's lock, taking none, importing nothing. Whatever it leaves (no hook wired, the
  hook threw, the page died) `run()` does at launch for any authoritative library without `sentinelAt`; both are
  idempotent. A live sentinel without `sentinelAt` (the page died between the two databases) is repaired from the
  sentinel's own `v4.at`, which is why `sentinelAt` is that value and not the clock. Order, which is the crash
  contract: one `memoir.client` transaction (the copy to `pre-v4`, or to an inbox key when `pre-v4` is taken,
  and the sentinel with the copied `fallbackRevision`), then one library transaction (`sentinelAt`, the state of
  `pre-v4`). No live record and no sentinel yet installs the sentinel; no live record after one was written is
  an older build's Delete all, which is 3.11's, so nothing is put back. `run` looks at the live record *before* it
  imports anything (collect, then finish what is pending), so the stale keys of a library whose hook never ran are
  held before any import can see them. The copy goes to `pre-v4` only while `imports.preV4` is `none`: once it is
  `done`, `ignored` or `pending`, a later write of an older build (after its own Delete all wiped the key, say) is an
  inbox key like any other and is imported.
- *Verified, and what "verified" means.* If the fingerprint of the live record at retire equals the committed
  `migration.source`, `pre-v4` is `done` without an import, after a check that every `id@updatedAt` of it is in the
  library (`covered`). Otherwise `pre-v4` is `pending` and imported like any snapshot (M2). `preV4Fingerprint` is the
  fingerprint of `pre-v4` as it was when it was marked done; a scrub rewrites `pre-v4` afterwards, so that field
  describes the key at that time, not now.
- *Pending is the presence of a key.* `pre-v4` with `imports.preV4` none or pending, and every inbox key not in
  `imports.held`. Inbox keys are `uuidFromHash(sha256(label, text, counter))` with candidates 0 to 3 and the first
  free one taken inside the transaction; a taken key is never reused, a second identical snapshot gets the next
  one. Fresh ids are the migration's formula (`oldId, key, bump`), notice copies use `derivedId(NOTICE_ID, createdAt,
  0)`: two devices agree. No hashing happens inside a transaction: plan from a read, hash, write with a guard,
  `Replan` when the record's `rev` or absence moved.
- *Stale keys at the first sentinel.* An inbox key that is there when the library has no live record (or `preV4` is
  `ignored`) is not an older build's write since the migration: it is held with the new reason `stale-source`,
  written before the sentinel, so a crash cannot import it. So is an `ignored` `pre-v4` itself (the migration found
  no live record: an older build's Delete all): it is held under the key `memoir.archive.pre-v4`, so the person
  answers for it the same way (Add or Remove), and Release C never deletes a copy nobody was asked about. The hold
  happens only in the retire (while `sentinelAt` is unset), so a `pre-v4` that became `ignored` by a Remove is not
  asked about again.
- *Import rules as built.* Per memoir X of a snapshot, in this order:
  1. The watermark: X older than `clearedAt` is held, not imported; the other memoirs of that snapshot are imported
     at once and the snapshot is kept (`held` entry with `older-than-clear` and the count) until the answer.
  2. The notice memoir is ignored while unchanged (`createdAt === updatedAt` and the content equals the template).
     Once edited it is an ordinary memoir of the person's under the id of its copy, `derivedId(NOTICE_ID, createdAt)`:
     the id comes from the notice's lineage, not from its content, so a second edit is the same memoir (replaced by
     the newer one), and a copy the person deleted stays deleted (the tombstone applies) until a newer edit. The
     watermark applies to it too, and the copy is recorded in `imports.renamed` (`oldId` the notice id).
  3. A renamed id matches on `id` plus `updatedAt`, then on the fingerprint (`memoirKey`); no match is a new
     memoir under a fresh id with a new `renamed` entry. Nothing of a renamed id is ever replaced.
  4. A tombstone with `updatedAt >= X.updatedAt` keeps X out (and puts the id in `imports.scrub`); a newer X is added
     back and clears the tombstone, as a save does.
  5. An existing E: X not newer is unchanged; X newer replaces through `recordFromEdit(effectiveMemoir, loadedE,
     {rev + 1, today: ''})`, the P1a recursion with E as the stored record, so unknown keys (top level and
     nested) of E survive and X-only unknown top-level keys are carried over. An E that cannot be read: X is
     added under a fresh id.
  `effectiveMemoir` deletes a top-level field that X lacks and E has only when X's `_w.fields` lists it, or X has no
  stamp, the field is in `imports.seen[id]` and in `STEP1_FIELDS` (exported; the fields the step 1 build can represent).
  `seen[id]` is the field names of the version just imported, set after an add or a replace. An untouched record
  keeps its old stamp; a replaced one is stamped by this build.
- *N1 (deletion detection) as built.* Candidates are source ids (`imports.source`) missing from a snapshot, with
  three guards: a snapshot that has the notice id yields none (it is the base, not a list the person kept), a snapshot
  that shares no id with `source` yields none (another lineage), and an unreadable record counts as present. A
  candidate must still be in the library with `updatedAt <= source`, not tombstoned, not in `imports.scrub`, and not
  in the new `imports.declined`. The `old-removed` notice unions open ids and replaces an answered notice. Remove
  tombstones exactly the listed ids, and skips (counted in `skipped`) one that was edited since. Keep writes
  `<id>@<updatedAt of the library's copy>` to `declined`: that version is not asked about again, a different one
  (edited or restored since, still not newer than the source) is a new question. The base is never replaced by a
  snapshot.
- *`imports.held` and the answers.* A held entry is `{inboxKey, reason: 'older-than-clear' | 'stale-source', count}`.
  A snapshot that was only partly held keeps its key and its entry; Add imports it with the watermark ignored and
  deletes the key, then drops the entry, then marks the notice, so a crash leaves an entry for a key that is gone,
  which the next run drops (and the notice follows its count). A held `pre-v4` is not deleted by an answer: Add imports
  it; Remove rewrites it in place without the memoirs the entry waits on (the ones the watermark kept out; ones that
  were imported at once stay), so no title or text of what the person removed stays on disk, and marks
  `preV4: 'ignored'` when it was still owed. The key itself waits for C. `contentCheck` (b) and (b2) look at `pre-v4`
  in every state: an `ignored` one is covered after Add (imported) or Remove (rewritten without the memoirs), and
  blocks (a) until then. An edited notice memoir counts as a memoir of the person's everywhere a held count or a
  Remove looks (an edited one holds their own words; the unchanged one never counts). A new Delete all (3.11) clears
  held entries and their notice; the held key goes with the stores that D already wipes.
- *localStorage keys.* `memoir.archive.v2` and `.v1`: one `memoir.client` transaction puts the inbox key (skipped if
  present) and rewrites the sentinel with `fallbackRevision`, and only if the live record is a sentinel; the local key
  is removed after that commit. A crash in between collects it again to the same key. `imports.lastFallbackRevision`
  records an applied revision, and an already-applied one is only removed, as is one whose revision the sentinel or
  `pre-v4` already carries (3.6 step 4). `storage.ts`'s own rule decides what is stale: an unmarked v2 (its revision
  is `local-v2:<updatedAt>`) that is not newer than the migrated record's `updatedAt` is a copy the old record
  already superseded. It is held as `stale-source` (written before its key exists, never imported, never a base
  for deletion proposals), and the person may still Add it. Only the memoirs the library does not already have at
  that version or a newer one (or a tombstone, or a renamed match) are counted; a copy with none is dropped without a
  notice, its unreadable values kept in salvage. A scrub recounts a held stale snapshot the same way. A marked one is a fallback by its revision alone. A
  value that is not JSON is kept as text and salvaged by the import.
- *Scrub.* Not called by `run`. Ids are `imports.scrub` plus `meta['scrub']`. `pre-v4` is rewritten in place (one
  put); a held snapshot is moved to a new key without the ids (meta entry first, then put and delete in one client
  transaction, then the old entry removed), never edited in place; salvage records and their `meta['salvage-index']`
  entries go in one library transaction (an index that lists fewer records than the store holds is checked
  against the store); processed ids then leave both lists. The list is a work queue and the tombstone is the long
  memory. A pending inbox key is not scrubbed: its import will keep the id out. A held entry's count is the number
  of memoirs that still wait in the key (the watermark's, or all of a stale one), not the ones that were imported at
  once, and follows what the key holds, so a run cut after the rewrite brings it right; a snapshot scrubbed to
  nothing ends its notice. A deleted renamed memoir (a duplicate id kept under a fresh one) is scrubbed through
  `imports.renamed`. The entry's `key` is a fingerprint of what the app can see, so two old copies that differ only in
  a field it does not know share it. The old copy in `pre-v4` and in held snapshots is therefore the record that is
  equal, key by key, to the `duplicate-id` salvage record the migration kept of it (matched to the entry by `oldId`
  and fingerprint); with no such salvage record (an entry made by an import) the fingerprint decides, unless the
  keeper's own entry has the same one, in which case nothing is removed. The salvage record goes in the one salvage
  transaction that also removes its index entry.
- *Old builds.* The sentinel is read by the P1a build (the current `storage.ts`), by step 2 (master, 00d11b2, no
  P1a) and by step 1 (`deploy/step-1`, fb40176; the last two are vendored verbatim under `old-builds/` with their
  headers, only to be driven in tests). Tests pin, for each, that after the retire it reads one notice memoir, writes
  nothing to `memoir.library`, and that its first save is imported with no loss, no stripping and no resurrection.
- *Crash sweeps.* Sixteen scenarios (retire with no hook, a changed live record with several batches, inbox keys with
  replace, add, notice copy and junk, held, localStorage, a stale localStorage fallback, scrub of the stores, scrub of
  held snapshots, scrub of a deleted renamed memoir, no hook with stale inbox keys, a save after an older build's
  Delete all, both answers of old-held, the stale-source answer, both answers of old-removed). Each cut point count is pinned, each cut is
  followed by a read in all three old builds (the old record or the notice memoir, nothing else), the rerun ends equal
  to an uninterrupted run, and a further run writes nothing. The sweeps found one bug (a scrub cut after the
  in-place rewrite left a stale count), fixed above. Round 1 of the review found ten more, each now a test:
  stale inbox keys imported when the hook did not run, a save after an older build's Delete all never imported,
  Remove on a held `pre-v4` leaving the text on disk, the edited notice memoir's copy coming back and ignoring the
  watermark, stale localStorage fallbacks collected, a deleted duplicate-id memoir surviving in `pre-v4` and salvage,
  held counts drifting, `declined` never expiring, and two documentation items.
- *`contentCheck()`* is Release C's (a), (b) and (b2). (c) (the backup times) and (d) (the clock) are C's: it does
  not have those inputs.
- *Judgment calls.* `declined` and the `stale-source` reason are new fields of `ImportsState` (no new store, no
  format change: an older value without them reads as empty). The retire is not held by the watermark (it moves
  data between two keys; the import decides).
- *The lease (done in 4c, see "As built (4c)" in 3.5).* Every library write of this module calls `options.fence(tx, step)`
  first, and the salvage writes and `answerOldRemoved`'s removals pass it to the 3c library as `inTransaction`. Without Web Locks
  the default `fence` is the lease's; a `superseded` skip is what a second run or a stale one reports, and a Delete all that
  begins mid-run ends it as `clear-pending`. The writes to `memoir.client` are not fenced but guarded in their own transaction
  (the live sentinel and the pending-clear markers are what they were when the operation began, as above).
- *For 4d.* `run` is idempotent and cut-safe at every commit; the fuzz can call it after any old-build write.
- *For 5a.* **Saves, restore and merge stay on the old layout until the migration commits** (`library.save` and `merge` refuse a
  library that is not authoritative). Build the migration and the imports over one `LibraryStore` if you can; a second store over the
  same database still shares the lease. Call `imports.run()` on every launch, after the migration (and `clear.open()`), and wire
  `migration.onCommitted` to `imports.onCommitted()`. Call `scrub()` when idle, never inside `run`. The two
  answers are the buttons of `old-held` and `old-removed` (Add or Remove; Keep or Remove); an answer to a notice
  that is not open returns `skipped: 'no-notice'`. Nothing here shows a notice or a count: it is the
  notices record plus the `totals` of `run`. **Wording of `old-removed`.** The candidates are memoirs that a snapshot
  of an older build no longer lists; that is not the same as the person deleting them (an older build may have lost
  them, or never had them), so the copy must not say "you deleted". Say something like "these are no longer in an
  older version's copy" and offer Keep (the default) and Remove. **Wording of `old-held` for a stale fallback.** A
  stale localStorage fallback is held only when it has a memoir the library lacks, so the copy for `stale-source`
  can say "an old copy holds N memoirs that are not in your library" (Add or Remove); there is no notice at all for
  a copy the library already covers.
- *Open questions.* (1) A held snapshot has no age limit; should an unanswered `old-held` expire (and who deletes
  its key)? (2) An inbox that is never drained because the library is not authoritative keeps old writes forever;
  5a's copy should say so. (3) `run` takes at most 8 rounds of collect-and-import per call; an old tab that writes
  without pause is picked up by the next launch.

### 3.7 Old builds and rollback

What each build sees after migration. This is the rollback story.

| Build | Reads | Writes | After migration |
|---|---|---|---|
| A, B (new) | `memoir.library` | `memoir.library` | Normal. A cannot start a migration but fully uses a migrated library. |
| Step 2 plus P1a, and the feature batch | old record (a sentinel) | old record, verbatim for what it does not know | Shows only the notice memoir: a valid memoir titled "Update Memoir to see your library" with a body that says the library is safe and an update is needed. Anything the person saves lands in `memoir.archive` and the imports collect it; a record it edits carries its `_w` stamp. If the person edits the notice memoir itself, the edit is imported as a new memoir (3.6). Unknown fields survive, so a later import keeps them. |
| Step 2 without P1a, current master | old record (a sentinel) | old record, every memoir through its own `parseMemoir` | Same view. Whatever it saves reaches the imports with fields stripped and without a `_w` stamp, so the import keeps the new library's value for every field except those the person could have cleared in that build (3.6 stamp rule). |
| Step 1 | old record (a sentinel) | old record, whole list, no lock | Same view. If its tab still holds the old library in memory, its next save rewrites that whole list into `memoir.archive`: the watermark, tombstones, lineage rules for deletions and `held` rules in 3.6 apply, so a deleted diary is not resurrected, nothing is lost and a deletion only becomes a question ("Remove them here too?"), never an action. |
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
  (3.9). For builds without it, the import uses the per-record stamp and the "previous old-side version had
  the field" rule (3.6). A sealed memoir is protected twice: the sealed envelope (3.10) means no shipped
  build shows it, and if an old build re-saves the array the envelope is carried verbatim as an unreadable
  record.
- **Any release that raises `format` also raises the IndexedDB version of `memoir.library`.** That is what
  makes every older open tab receive `versionchange` and close, and what makes an older build that opens the
  database later fail with a VersionError, which the facade reports as the newer-format read-only state, never
  as "no library". As a second line of defence every write transaction of a build reads `meta['library']`
  first and aborts if the gate is closed, and nothing is written into a library that has no meta record
  (only `ensureMeta` creates it).
- The sentinel replaces a real library in the old key, so it must never be written by a build that has not
  committed (3.5 steps 1 to 5). A test pins this order.

### 3.8 Release sequence

Same spirit as `18-two-step-deploy.md`: each step is deployable alone, each has a proven way back. The
first steps exist only because today's builds strip fields on save; they are needed whether or not the new
layout ever ships.

| # | Release | Contains | Rollback target | Then wait |
|---|---|---|---|---|
| 1 | **Step 1** (live) | as in docs 18 | previous | none |
| 2 | **Step 2, with P1a and S1 inside it** | Step 2 as built, plus the storage-path pass-through, the per-record writer stamp and the explicit refusal to read a record with a `sealed` or `sealedUntil` key (3.9). Step 2 has not been deployed, so P1a ships *inside* it. **Fallback only:** if step 2 goes out first, P1a ships right after as "2.5" | step 1 | **4 weeks on the web** and one native release, so stale tabs, step-1 and step-2-without-P1a builds are gone. No telemetry exists, so the wait is fixed |
| 3 | **Feature batch** | The features waiting on master (seals, feeling, names, own words and the rest), **the sealed envelope** (3.10: storage, backup format 2, restore fail-closed), **P1b** (an honest "value too large" error that offers save-to-file, and a nudge to back up when the old record passes about 100 MiB). **Commit `release-floor.json` with the floor set to the step 2 plus P1a version id** | **step 2 plus P1a** (enforced from here on) | the same wait |
| 4 | **A** (reader) | The new store, read and write, sentinel/inbox/imports code, `updateArchive` shim, Delete all (3.11), backup/restore adapted, quota check. `MIGRATE = false`. New installs still use the old record | release 3 (nothing migrated, so nothing to understand) | two weeks on the web, one store release on native |
| 5 | **B** (writer) | Flip `MIGRATE = true`, progress banner, the hidden debug page results checked beforehand. New installs start in the new layout. **Raise `release-floor.json` to the version id of A.** Migrates **per device, gated:** only when no write to `memoir.archive` without the P1a build tag was seen on that device in the last 14 days (below) | **A**, enforced | until it has proved itself |
| 6 | **UI refactor** | Summaries and lazy photos (4.3) | B | none |
| 7 | **C** (retire) | Delete `pre-v4` when the content check in 3.6 passes (at least 90 days, 180 without a post-migration backup) | B | none |

**The per-device gate for B.** A P1a build writes a small build tag into the old envelope (`w: build`; an
envelope-level hint, separate from the per-record stamp). Builds without P1a drop it when they rewrite the
record. At startup B reads the live record's envelope: if it has no `w` and its `updatedAt` is within the
last 14 days, a stamp-less build wrote to this device recently, so migration waits and is retried on later
runs. This keeps a device that still alternates with an old build or tab from migrating under it.

**Rollback script.** The undo in docs 18 is a one-statement PowerShell command. Replace it (in the
`deploy/step-1` branch's copy and in `master`) with `npm run rollback:web -- <versionId>` which reads
`release-floor.json` (`{ "floorVersionId": "...", "floorCreatedOn": "...", "since": "..." }`), looks up the target's creation time (see "As built (RF)" below),
and refuses (with the message "This version is older than the rollback floor. Older versions cannot show
your library safely.") any target created before the floor. The file is committed with release 3, with the
floor at step 2 plus P1a, because from the feature batch on a rollback to a build without P1a would strip
fields and open seals; release 5 raises it to A. **Residual risk the script cannot cover:** the packaged
desktop app runs from `file://` with a fixed user-data folder, so an old portable or installed exe started
against the same profile runs old code against new data. That is the same situation as a stale tab (the
old code sees only what it can read, and the imports collect what it writes), but it is not stoppable by a
web rollback script. Native stores cannot roll back at all.

**As built (RF).** `scripts/rollback-web.mjs` and `release-floor.json` at the repo root. This differs from the
sketch above in one way: it does **not** judge age from `wrangler deployments list`. That list shows only the 10
newest deployments, and every rollback and every secret change adds one, so the floor would fall out of the
window (every rollback refused) and a re-deployed old version would look newer than the floor. Age is the
version's own creation time instead.

- Usage: `npm run rollback:web -- <versionId> [--dry-run] [--version-file <path>] [--floor-file <path>]`.
- `release-floor.json` is `{ "floorVersionId", "floorCreatedOn", "floorName", "since", "note" }`.
  `floorCreatedOn` is the floor version's `metadata.created_on` (from `npx wrangler@4.170.0 versions view <id>
  --json`), written down when the floor is set, as a full UTC time with a Z (`2026-11-20T10:03:41.118Z`); a
  looser value is refused because it would be read in some other zone. A floor with either value missing or
  malformed refuses everything. On every real run the script also looks the floor version up in Cloudflare and
  refuses if its id does not match or its `created_on` differs from `floorCreatedOn` by more than 1 second,
  which catches a wrong id or the wrong account. Rehearsals (`--version-file`, `--floor-file`) skip that lookup.
- The script looks up the target with `versions view <id> --json`, and refuses it if it was created before the
  floor, if its creation time cannot be read, or if the details are for another version. The floor version
  itself is allowed.
- Before the lookup it compares the floor with the one on `origin/master` (`git fetch origin master`, then
  `git show origin/master:release-floor.json`). A newer floor there is a refusal ("update this checkout"); if
  git cannot answer, it warns and goes on. The fetch runs unattended (no prompts, no stdin, about 20 seconds
  at most); if it fails or times out the cached `origin/master` is not trusted and the warning is printed.
- `--dry-run` runs every check and prints the pinned `wrangler rollback` command without running it.
  `--version-file` reads a saved `versions view --json` output instead of asking Cloudflare, and implies a dry
  run. `--floor-file` uses another floor file, so the 5.4 rehearsal can test a set floor; it is allowed only with
  `--dry-run` or `--version-file`, and skips the origin comparison.
- The real rollback is the pinned `wrangler rollback <id>`, which still asks for confirmation. Wrangler exits
  0 when the confirmation is declined, so the script only says to check its output for "has been deployed".
- **Before release 3 there is no floor** (`floorVersionId: null`) and the script refuses everything with a
  pointer to the docs 18 rollback (`npx wrangler@4.170.0 rollback <id>`). Docs 18 keeps its own rollback command
  until release 3; the docs 18 edit on `deploy/step-1` happens at release 3.
- **Do not change secrets while a below-floor build is live.** A secret change creates a new version that
  copies the code of whatever is live, so the below-floor code would get a new creation time and pass the check.
  The same goes for any other way of creating a version from live code.

What can ship together: P1a and S1 with step 2; P1b and the sealed envelope with the feature batch; the new
fake IDB and the new store code with each other (not wired until A); the UI refactor with C. What must
**not** ship together: A and B (otherwise the rollback target of B is not in the field), B and the UI
refactor (one change at a time while data is moving), P1a and the feature batch (the whole point of the
wait).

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
It ships inside step 2 (3.8), so the module has two forms: **step 2** (no seal support) and **the feature
batch and later** (seal and envelope aware, 3.10). A constant `SEAL_AWARE` selects the form.

**Reading.** `readStoredRecord(raw)` returns `{ memoir, raw }` or `null` (unreadable):

1. **S1, step 2 form (`SEAL_AWARE = false`).** If `raw` has a `sealed` key **or a top-level `sealedUntil`
   key**, the record is unreadable and kept verbatim. Step 2 has no seal support: its `parseMemoir` would
   drop the field and show the memoir, so a record written by a later build must fail closed explicitly.
2. **Feature batch form.** A `sealed` key means a sealed envelope: validate per 3.10; failure means
   unreadable. A top-level `sealedUntil` on a plain record is read normally (it is upgraded on the next
   write, below).
3. Otherwise `memoir = parseMemoir(raw)` (of `unwrap(raw)` for an envelope). `null` means unreadable. So
   **the set of readable and unreadable records is exactly today's**, apart from the seal rules.
4. **Seals fail closed.** If `'sealedUntil' in raw` and `normalizeDay(raw.sealedUntil)` is `null` (a value a
   newer build wrote that this build cannot interpret), the record is unreadable and kept verbatim. It is
   never shown, and its title is hidden by `describeUnreadable` as today.

**Writing.** Inside `updateIndexedArchive`, `updateLocalArchive` and the legacy local writers, the output
array is built by `toStoredRecord(next, raws)` instead of using `next` as is. `raws` is the list of raw
records read in the same transaction. For a memoir `M` in the output with raw `R` and `baseline =
parseMemoir(unwrap(R))`:

*Pairing `M` with `R`.*

- **By object identity first.** An output memoir that is the very object read as input is *untouched* and
  is written as `R`, byte for byte.
- **By id only when the id is unique** among the input memoirs. When the input has several memoirs with one
  id (`mergeLibrary` already tolerates that), pair by id only with the **first** such input, the one
  `current.find` returns and `mergeDraftForSave` merged against; the others are matched by identity or not
  at all. Never pair two outputs with one `R`.
- **`upsertMemoirInArchive` changes** (`document.ts`, around line 313): it currently drops *every* memoir
  with the saved id (`filter(current => current.id !== memoir.id)`), which would delete duplicate-id
  memoirs a person never saw. P1a makes it replace **only the matched memoir** (the first with that id) and
  keep the others.
- **Edits versus replacements.** Pass-through applies only to an *edit derived from `R`* (save, delete). A
  whole-memoir replacement (restore, `.memoir` import, `mergeLibrary` replacing an existing record) is a
  different memoir that happens to share an id and is written **as is**. `updateArchive` takes
  `{ derivedFrom: 'edit' | 'replace' }`; in `'replace'` mode only identity pairing applies. Save and delete
  use `'edit'`; import and restore use `'replace'`.
- A memoir with no raw (new) is written as the edited `Memoir`.

*Building the stored record from an edited `M` and `R`.*

- Each known top-level field is replaced by the edited value **only if it differs from `baseline`**; it is
  deleted if the edit cleared it; otherwise it is **left exactly as in `R`**. Unknown top-level keys of `R`
  are kept. This one rule covers three cases: a field the build does not know, a known field with a value
  this build rejected (a newer `feeling` word, a `dayDate` in a future format), and a field this build
  would have cut (names over 20 or 60 characters, own words over 280, audio over 9 MiB, an unusable link).
  **Caps and rejections never silently drop data**; the raw value stays unless the person edited that very
  field.
- **Known limitation, accepted:** if the raw value was rejected (parsed as "none") and the person then
  "resets" the field to none, the edit equals the baseline, so the raw value stays. An optional `touched`
  set (`updateMemoirFeeling` and similar mark the field they edit) can close this later; it is not part of
  P1a.
- **People and places** are lists and merge, not replace. When edited, the visible names are
  `mergeNameLists(baseline.people, edited.people, parseNames(R.people))`, and the entries of `R.people` that
  `parseNames` dropped (beyond the cap of 20, or text it cut) are appended verbatim afterwards, so hidden
  names survive. Same for `places`.
- **Recursion into a sub-object only when its identity is unchanged; otherwise the new value is written as
  is.** Assets: the same `id` *and* the same `dataUrl` (a changed photo is a new asset). Sections: the same
  `id` (editing `caption` or `body` is the normal edit, and unknown keys of that section survive).
  `musicTrack`: the same `kind` and the same `url` or `dataUrl`. `diagnostics`: recurse only when equal to
  the baseline's. Inside a recursion the same rule applies (changed known field wins, everything else comes
  from `R`). **If an `id` repeats within one memoir's `assets` or `sections`, nothing in that list is
  recursed into** and the new values are written as is, because the pairing would be ambiguous.
- **Per-record stamp.** Every record this build **edits** (not one it only carries) gets
  `_w: { build: string, fields: string[] }` at the top level, where `fields` is the constant list of
  top-level memoir fields this build knows (`KNOWN_MEMOIR_FIELDS`, checked by a test against the `Memoir`
  type) and `build` is the package version. An untouched record keeps whatever `_w` it had. Builds without
  P1a drop `_w` when they rewrite a record (their `parseMemoir` does not know it), which is what "no stamp"
  means to an importer (3.6).
- **Envelope.** `{version: 3, updatedAt, memoirs, fallbackRevision, w: build}`. `w` is only the build tag
  the per-device gate in 3.8 reads; the field-level information is the per-record `_w`.

**Sealed envelopes inside `toStoredRecord`** (S2, feature batch form):

- `baseline = parseMemoir(unwrap(R))`, and the pass-through rules above run **inside `sealed.memoir`**, so
  unknown keys of a sealed memoir survive an edit.
- A memoir whose edited `sealedUntil` is valid is written as an envelope; one whose seal was cleared
  (unsealed or opened early) is written **plain**. Sealing converts plain to envelope and unsealing
  converts envelope to plain, with the same pass-through.
- **New, imported and restored memoirs** (no raw, or `'replace'` mode) with a valid `sealedUntil` are
  wrapped.
- An **untouched plain record that has a valid `sealedUntil`** (written before the envelope existed) is
  upgraded to an envelope the next time the array is written for any reason; its content is unchanged.

**Tests.** A corpus test: for several thousand generated and fixture records, `readStoredRecord` accepts
exactly what `parseMemoir` accepts (plus the seal rules, in both forms). Round trips: an untouched save
leaves every raw record deep-equal; editing the title keeps unknown, rejected and capped fields; editing a
capped field replaces only that field; people and places keep hidden names; an edited section keeps its
unknown keys and a changed asset does not inherit the old one's; repeated ids inside a memoir are not
recursed into; a duplicate-id library saved through `upsertMemoirInArchive` loses nothing; `'replace'` mode
writes a restored memoir as is; `_w` is written on edited records only; sealed and unreadable records
survive any save; a step-1 fixture saving afterwards still reads everything. `.memoir` import/export and
`mergeLibrary` behaviour is asserted unchanged.

### 3.10 The sealed envelope

Goal: a sealed memoir must not be displayable by **any build that exists today**, including a rollback. All
shipped builds keep an invalid record verbatim and never show it, so a sealed memoir is stored as a record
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
(`title === null`) in every build.

*What old builds do with it (the side effects, stated honestly).* They keep the record untouched on every
save and never show it. Current master reports it only as a count of records that "couldn't be read", and
names it by its seal line in damage messages while the seal date is in the future. **Step 1 shows nothing
at all** (it neither counts nor names unreadable records). It does not print the seal line anywhere else.
Further effects, accepted:

- the old build shows "1 memoir couldn't be read" (master) for each sealed memoir;
- an old build's library backup **silently omits** sealed memoirs (master lists them only as unreadable;
  step 1 has no backup);
- a memoir whose seal date has passed is **still hidden** in old builds, because the record stays an
  envelope until the person edits it or opens it in the Reader of a new build (When, below).

*Rules.*

- **When.** A memoir with a valid `sealedUntil` is stored as an envelope. Once the day has come it is
  written **plain** in exactly two cases: (a) an edit or save of that very memoir, on or after its day, and
  (b) the person opens it in the Reader on or after its day, which persists the settle through the normal
  save path. Either way the day moves from `sealedUntil` to a new known field `capsuleOpenedOn` (same
  `YYYY-MM-DD`; "Open it now" sets it to that day), and `updatedAt` is not touched. Why plain: an envelope
  is invisible to every older build and to every manifest-1 reader, so a memoir that had already opened
  would stay hidden there for good; `capsuleOpenedOn` is an unknown field that older builds pass through,
  and the UI still shows the memoir as a past time capsule. Clearing the seal early writes plainly too.
  **Nothing else settles a capsule.** A write that merely carries the record (another memoir was edited, a
  restore, a fallback copy, a backup) writes it back exactly as stored, an envelope included, however far
  past its day: a device clock that is wrong must not open a capsule for good. (A plain record with a seal
  becomes an envelope on any write, content unchanged.) A wrong clock can still settle a capsule once the
  person opens it in the Reader, because the day it settles on is today's, which is the same as the person
  opening it early with the clock they have. New builds unwrap on read always; whether it is *shown* is
  still decided by `isSealed(memoir, today)`. A restore or `.memoir` import of a copy that carries no seal
  never replaces a stored sealed memoir (it would undo the seal; the person is told the copy was kept
  sealed and to open the memoir first to restore it), and a `.memoir` file of an open memoir carries
  `capsuleOpenedOn`, not `sealedUntil`.
- **Validation (read).** `sealed.v === 1`; `parseMemoir(sealed.memoir)` is non-null; its `id`, `createdAt`,
  `updatedAt` and `sealedUntil` equal the top-level ones. Anything else is unreadable and kept verbatim.
  Fails closed.
- **Where it applies.** The old format (`memoir.archive`, the localStorage fallback, `pre-v4`, inbox keys)
  uses the envelope, and `toStoredRecord` (3.9) produces and consumes it. In `memoir.library` the
  `memoirs` record holds the plain body, because no old build reads that database. Migration and imports
  **unwrap** before comparing and before writing (migration verify compares `unwrap(source)`, 3.5).

*Backup layout.* A library backup stores `memoirs/<n>.json`; today that file is the parsed memoir with each
photo's `dataUrl` replaced by `file` and `mimeType` pointing at a blob entry. For a memoir with a valid
`sealedUntil`, whatever the day, the file is the **envelope**, with the same replacement applied *inside* `sealed.memoir`:

```json
{ "id": "…", "createdAt": "…", "updatedAt": "…", "sealedUntil": "2031-01-01",
  "sealed": { "v": 1, "memoir": {
    "id": "…", "title": "…",
    "assets": [ { "id": "…", "file": "blobs/000001-photo-0001.jpg", "mimeType": "image/jpeg", "width": 960, "height": 720 } ],
    "musicTrack": { "kind": "audio", "file": "blobs/000001-audio.mp3", "mimeType": "audio/mpeg" },
    "…": "…" } } }
```

The blob entries and the manifest `memoirs[i].blobs` list are unchanged. Writing: `packageMemoir` wraps
after packaging. Reading: `describeMemoirBlobs` looks at `json.sealed.memoir` when `json.sealed` is
present, the blobs are put back as data URLs, then the envelope is validated and **unwrapped before
`parseMemoir`**, so `mergeLibrary` and restore only ever see plain memoirs and `sameContent` compares plain
against plain.

- **Manifest version.** A file that contains an envelope sets `version: 2`; a file without one stays `1`.
  A capsule that was opened (settled, so it has `capsuleOpenedOn` and no `sealedUntil`) is plain and does
  not count; one whose day has come but was not yet settled is still an envelope and does.
  Today's readers refuse version 2 ("made with a different version of Memoir and can't be restored here"),
  which is the fail-closed behaviour. **New readers accept 1 and 2 and refuse anything above 2.**
- **The reserved notice id** (3.6) is **dropped** by restore and by `.memoir` import in new builds: a
  backup an old build made while it only held the notice memoir must not put that memoir in the library.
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
  `meta['clear-intent'] = {marker, at, mode}`. If that cannot be written, the Delete all fails with the usual
  message and nothing has changed. localStorage then holds the `v2:` marker too when it is available (it
  covers the case where IndexedDB cannot open at all, as today). **A missing localStorage is no longer a
  problem**: the intent in `meta` is the marker.
- **Then, in this order** (the library is **authoritative**; see the next bullet for when it is not):
  (2) remove the localStorage archive keys (`memoir.archive.v2`, `.v1`, `.corrupt`) and the old v1 marker
  first, so a crash can never leave a stale fallback for the imports to collect; (3) one transaction in
  `memoir.client`: `clear()` the **whole** store (live record, `pre-v4`, every inbox key, corrupt copy, old
  receipts) and `put` a **fresh sentinel** (the notice memoir only) so old builds see a valid empty
  library; (4) one transaction in `memoir.library`: `clear` `memoirs`, `assets`, `salvage`, `tombstones`,
  `imports` (this also drops every held snapshot reference; an authoritative library then holds an explicit empty one, see as built) and `notices`; delete `meta['salvage-index']` (it
  holds titles, so leaving it would keep the titles of everything just deleted) and `meta['restored-copies']`; keep `meta['library']` with
  `authoritative: true`, set `clearedAt = now`, reset `stats`, set `meta['clear-receipt'] = {marker}` and
  delete `meta['clear-intent']`; (5) remove the v2 marker from localStorage.
- **Delete all when the library is NOT authoritative** (release A, which never migrates, or B before this
  device has migrated or while the migration is blocked). The new layout holds at most a partial copy and
  the old record is the real library. So: clear `memoir.client` **without writing a sentinel** (a sentinel
  would tell every build the library has moved), clear any partial copy in `memoir.library` (`memoirs`,
  `assets`, `salvage`, `imports`, `meta['salvage-index']`, `meta['restored-copies']`, migration state reset), **stay non-authoritative**, and remove the
  localStorage keys. A sentinel is written only when `authoritative` is true. The `old-delete-all` rule
  below also needs `authoritative` and `sentinelAt`, so it cannot fire here.
- **Replay.** On every open, a present `clear-intent` (or a `v2:` marker with neither an intent nor a receipt) is
  completed from step 2, in the mode the library is in when the replay runs. The intent records the mode it was
  started in, and the two differ only if the library was recreated or a migration committed in between; then
  the library's own mode is the safe one, because a sentinel is only ever written into an authoritative
  library. Each step is idempotent. Any crash point therefore ends in a fully cleared state.
- **Fresh B installs write a sentinel** when they create the library, and set `sentinelAt`. So the old key
  is present in every healthy authoritative state: after a clean new-layout Delete all, after a fresh
  install, after migration.
- **Delete all in an older build** (step 1, step 2, current master) clears `memoir.client` only, because it
  does not know the new database. It also wipes `pre-v4` and any inbox keys, which is **accepted**: the
  person asked for deletion and those keys are copies. The next A/B run sees the live record **missing**.
  It raises the notice `old-delete-all` **only if** all of these hold: the library is authoritative,
  `sentinelAt` is set, there is no `clear-receipt` newer than `sentinelAt`, and `memoir.client` existed
  before this run (an `onupgradeneeded` that created it means the database was removed wholesale, which is
  not an old Delete all: write a sentinel quietly). A v1 marker found in localStorage is treated as the
  same notice and is **never replayed into the new library**. If the person then saves something in that
  old build, its snapshot has no notice id and shares no id with the migration source, so it produces no
  `old-removed` candidates (3.6).
- **The notice** (copy to be reviewed): "An older version of Memoir cleared its copy of your library. Your
  memoirs are still here. Remove them from this device too?" Buttons: **Keep** (default, focused), **Back up
  first**, **Remove all**. Keep writes the sentinel back and removes the v1 marker; Remove all runs the new
  Delete all above. Nothing happens without an answer. Back up first runs the backup flow and returns to
  the same notice.
- **Watermark.** `clearedAt` feeds the import rules in 3.6, so a stale tab cannot bring a cleared diary back.
- `PartialArchiveClearError` stays and covers "one database cleared, the other not".

**As built (D)** (`library-clear.ts`; clarifications and the few places where the build chose, none of them a
change to the order above):

- *API.* `createLibraryClear({ store, locks, indexedDB, localStorage, now, createId })` returns `deleteAll()`,
  `open()`, `keepAfterOldDeleteAll()` and `removeAfterOldDeleteAll()` (which is `deleteAll()`). Each takes the
  Web Lock once and uses lock-free steps inside, so it touches both databases under one lock. `open()` is what
  the facade (5a) calls before its first read or write: it replays, then looks for an older build's Delete all,
  and returns `{ replayed, checked, sentinelWritten, raised, notices }`; the notice is also in
  `meta['notices']`, so `list().notices` carries it. The notice's UI is 5a's. `deleteAll()` returns
  `{ marker, mode, resumed, localKeysLeft }`.
- *Intent and mode.* `meta['clear-intent']` is `{ marker, at, mode }`; the mode is what the library was when the
  Delete all began (`authoritative` is `meta['library'].authoritative`). **The replay uses the library's current
  mode, not the recorded one** (safer: a sentinel is only ever written into an authoritative library). They
  differ only for a library recreated since (recorded authoritative, now not: no sentinel) or one a migration
  committed in between (recorded not authoritative, now authoritative: sentinel). A library with no
  `meta['library']` yet gets a not-authoritative one first, because the intent has to be written under a meta
  record (a fresh B install is claimed by the facade before this, so it is authoritative by then).
- *A library record this build cannot read* (`unreadable-meta`: a damaged record, a format-1 record without its
  `stats`) does not make Delete all impossible. Before the intent is written the record is replaced by a fresh
  not-authoritative one (`replaceUnreadableMeta`: it held nothing this build could use), so the Delete all runs in
  the not-authoritative mode: both databases cleared, **no sentinel**, `clearedAt` set. A library at a **newer
  format** is still refused (`LibraryReadOnlyError`) and nothing is touched.
- *Writes wait for the replay, in both layouts.* While the intent is there every write transaction of
  `memoir.library` is refused with `LibraryClearPendingError` (checked in `handle.write`, in the same
  transaction as the writes). **The old layout's writers in `storage.ts` (`updateArchive`, and the legacy
  migration inside a read) refuse too**, under the archive lock and before anything is written: pending means
  `meta['clear-intent']` exists, or a `v2:` marker is in localStorage with no `clear-receipt` (a marker beside a
  receipt is a finished Delete all's leftover). Without this, a not-authoritative Delete all whose step 3 failed
  would let the person save into `memoir.client` and the replay would wipe it. The check opens `memoir.library`
  only if it exists (an open that would create it is aborted), so a device that never had it is not changed.
  Reads still work. `save`'s "replay a clear intent" step (4.1) is therefore the facade's `open()` before it, and
  a retry after this error.
- *What a pending clear shows.* `list()` reports `clearPending: true` with no summaries, no unreadable titles and
  no notices; `listSalvage()` is empty; `load`, `loadAsset`, `readSalvage` and `each` reject with
  `LibraryClearPendingError`. The deleted memoirs, the titles in `salvage-index` and the rest stay unreadable
  until the replay has finished (and step 4 has by then usually removed them).
- *Step 4* clears the stores whole and deletes `meta['notices']`, `meta['scrub']`, `salvage-index` and
  `restored-copies`. **In an authoritative library it writes an explicit empty `meta['imports']`**
  (`preV4: 'none'`, empty `source`, `seen`, `renamed`, `held`, `scrub`), so 4b has no missing record to
  special-case. In a not-authoritative one it deletes `imports` instead: 4a writes `imports.source` once, at
  migration, and an existing record would look like that. In **both** modes it sets `clearedAt = at` and resets
  `stats`; in the not-authoritative mode it puts `meta['migration'] = { state: 'idle' }` and step 2 also removes
  the localStorage mirrors `memoir.migration.attempts.v1` and `memoir.migration.blocked.v1` (3.5). The receipt
  carries the same `at`. `lastWrite` is left as it was.
- *`sentinelAt` is refreshed by an authoritative Delete all* (to the receipt's `at`). Without that, the receipt
  would always be newer than `sentinelAt` after the first Delete all, and the `old-delete-all` rule below could
  never fire again: "a receipt newer than `sentinelAt`" now means a receipt whose clear did not write a sentinel.
  **4a and 4b must set `sentinelAt` whenever they write the sentinel** (migration retire, fresh install), or the
  rule never fires for that library.
- *Nothing may keep the library closed for ever.* Step 2 removes each key in its own `try`: a key that cannot
  be removed is reported (`localKeysLeft`) and the Delete all goes on (a localStorage that throws cannot be read
  for the library either). A `setItem` that fails for the marker removes an older marker, which would no longer
  be this Delete all's. Step 3 tries `clear()` and the sentinel; if `memoir.client` cannot be opened or committed
  to it is deleted (`indexedDB.deleteDatabase`) and, in the authoritative mode, made again with its sentinel. If
  that fails too, **step 4 still runs**: the library's own copy (memoirs, assets, salvage, titles) is cleared, but
  the intent stays, marked `clientPending: true`, with no receipt and no `sentinelAt`; the old layout stays closed
  to writes, and `open()` tries step 3 again each time. So no persistent failure can leave `memoir.library`
  holding what was deleted, and none can leave the old layout open to a write the replay would wipe.
- *A `memoir.client` that does not answer.* IndexedDB queues an open behind a delete that another connection is
  blocking, and the queue does not move until that connection closes; waiting for it would hold the Web Lock, and
  with it the whole tab, for as long as the other tab does. Every open and delete of `memoir.client` in
  `library-clear.ts` therefore gives up after `clientTimeoutMs` (default 5 seconds, `ClientTimeoutError`; a
  connection that comes through late is closed again). In the replay that is a failed step 3: the fallback
  delete times out too, step 4 still clears the library's own copy, the intent stays (`clientPending`), and
  `open()` rejects with `PartialArchiveClearError` (cause `ClientTimeoutError`) and releases the lock, so
  `list()` answers with `clearPending` and the next `open()` tries again. In the detection it is `checked: false`
  and nothing is raised. (A queued open that did get through after the other tab let go would have created
  `memoir.client`, so the run after that can see an existing, empty database: the residual risk below, answered by
  Keep.)
- *Replay.* Intent present: finish it. No intent and a `v2:` marker: if any `clear-receipt` exists the marker is
  stale (its Delete all finished, or an older one's leftover): it is removed and **nothing is replayed**; only
  with neither an intent nor a receipt is the marker replayed, from step 2, in the library's mode. Step 5 removes
  the marker key whatever it holds. (A stale marker from a Delete all that stopped between steps 4 and 5, left
  behind when a later one could not write its own marker, would otherwise have wiped what was saved after the
  later one.) A value in `memoir.library.pending-clear` that is not `v2:<uuid v4>` is ignored. If the library
  cannot be opened at all the replay does nothing and rejects (it does not touch localStorage without being able
  to read the receipt). **For 5a:** while a v2 marker is in localStorage and the library cannot open, the facade
  must not read the localStorage fallback as the library.
- *Errors after step 1.* The intent is written, so the Delete all will finish and is never reported as "nothing
  changed". `PartialArchiveClearError` (with the cause) covers "one database cleared, the other not" and a
  localStorage key removed; `LibraryClearIncompleteError` ("Delete all has begun but could not finish. It will
  finish the next time Memoir opens.") covers a stop with nothing cleared yet. Before the intent is written the
  plain error is thrown and nothing has changed. **For 5a:** with no IndexedDB at all (`LibraryOpenError`
  `unavailable`) Delete all cannot begin: data that exists only in the localStorage fallback has to be cleared
  by `storage.ts`'s old `clearArchiveStorage`.
- *Detecting an older build's Delete all.* `open()` only looks when `meta['library'].authoritative` is true and
  the gate is open. It opens `memoir.client` itself and reads `onupgradeneeded` (`oldVersion` 0) to know whether
  the database existed: **nothing else in the page may open `memoir.client` before `open()` has run**, or the
  upgrade it triggers is mistaken for an existing, emptied database. If this run created it, it writes the
  sentinel in the same transaction and sets `sentinelAt` (also when `sentinelAt` was not set: the old key is
  present in every healthy authoritative state). Otherwise it raises `old-delete-all` when the live record is
  missing, `sentinelAt` is set and no receipt is newer than it. A v1 marker in localStorage raises the same
  notice whatever the live record holds, only when the library is authoritative (otherwise the old layout is the
  library and the marker is the old code's business), and is never replayed into the new library or removed
  until the person answers. A notice that was answered (`kept`) is replaced by a new `open` one when it
  happens again; one that is open is left as it is (no new `at`).
- *Residual risk of that rule.* If `memoir.client` was removed wholesale (by a tool or a browser fault; clearing
  site data takes both databases together) **and an older tab recreated it, empty, before `open()` looked**, the run sees an existing database with no live record and raises
  `old-delete-all` although no older build deleted anything. A database that existed and a database an older
  tab just made are indistinguishable from the page. The cost is one question: Keep is the default and writes
  the sentinel back, and Remove all is only what the person chose; nothing is deleted without an answer. A test
  pins this behaviour.
- *Keep* removes the v1 marker first (so an older build started again cannot replay it), then puts the sentinel
  in `memoir.client` **only if the live record is missing** (whatever an older build saved there since is a
  snapshot for 4b to collect; a sentinel over it would destroy it), then sets `sentinelAt` and the notice's state
  to `kept`. The notice stays `open` until the last step, so a crash in between is repeated by pressing Keep
  again. *Remove all* is `deleteAll()`; it removes every notice and the v1 marker with everything else.
  **While a Delete all of this layout is pending** (`meta['clear-intent']`), Keep is refused with `LibraryClearPendingError`
  and touches nothing (it was a plain `Error` until the sweep after 5d): that Delete all removes everything, the notice
  included, so "your memoirs are still here" would be false. Remove all does not refuse in that state; `deleteAll()` resumes
  the pending Delete all and finishes it, which is what the answer asks for. See "Fuzz sweep after 5d" in 5.3.
- *For 5a: reads of the old layout are not withheld.* `loadArchive` and `readArchive` (the legacy path) still
  return the old record while a clear is pending; that is kept. 5a must call `peekClearState` before it shows
  the old list and, when it says a clear is pending (`intent`, or a v2 marker with no receipt), show "Delete all
  not finished" with a way to retry (`open()`) instead of the list. It must tell the person when
  `DeleteAllResult.localKeysLeft` is not empty ("Some copies on this device could not be removed"), and it must
  explain the case where a v2 marker exists but the library cannot be opened: the clear cannot be finished or
  checked, the old list must not be shown as current, and the person should try again later or restart.
- *The sentinel* is built by `buildSentinel` in `library-clear.ts` (version 3, the notice memoir under
  `NOTICE_MEMOIR_ID`, one placeholder photo, no seal, `v4: { migrationId, at }`; `migrationId` is the library's, or
  `'fresh'`). 4b reuses it for the retire step.
- *The watermark.* `meta['library'].clearedAt` is set by every Delete all; `isOlderThanClear(meta, updatedAt)`
  (in `library-store.ts`, re-exported by `library-clear.ts`) is the comparison (at or before). `save` uses it
  today: a save with a non-null `base` whose record is missing and whose `base.updatedAt` is at or before
  `clearedAt`, **and which has no tombstone**, is refused with `LibraryClearedBaseError` (a stale tab's copy of a
  memoir Delete all removed; a copy made after the Delete all is a deliberate new write, as after a single delete).
  A tombstone means the id was deleted the ordinary way since (for example Delete all, a restore that brought the
  memoir back with its old `updatedAt`, then a delete in another tab), and the single-delete rule applies:
  the save is a deliberate new write. The merge of 3c does not
  use it (a restore the person asked for ignores it). The import rules of 3.6 (4b) are the other reader.
- *For 4b.* Delete all wipes `pre-v4` and the inbox with the rest of `memoir.client` and, in an authoritative
  library, leaves `meta['imports']` explicitly empty (see step 4), so "nothing pending" is a record, not a
  missing one.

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
- *Built in 5c, with the places where it differs: see As built (5c).* The main one: **a save is never refused before writing** (the bullet
  "Before a save" above is deferred until 5d shows `estimate()` can be trusted, and then only for the library layout); the browser's own
  `QuotaExceededError` does that job, with the notice that already existed.

### 3.13 Backup reminder

Rule: show a calm reminder when the library has changed since the last backup and
`now - max(lastBackupAt, lastBackupAttemptAt, library.createdAt) >= 30 days` (14 days when persistence was
denied). Settings shows it as a line under "Last backed up ...". The Library screen shows a dismissible chip;
dismissing snoozes 7 days (`memoir.backup-snooze.v1` in localStorage). It is never a dialog and never
blocks. "Remind me to back up" in Settings switches the reminder and the large-library suggestion off
(`memoir.backup-reminders.v1` = `off`); the low-room line and the line in Settings stay. Two details found in the code:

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
  clearPending?: true                   // a Delete all has begun and is not finished: nothing else is reported (3.11)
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
Lock: (1) replay a clear intent (**as built (D):** `save` does not replay, it refuses: every write transaction
reads `meta['clear-intent']` and throws `LibraryClearPendingError` while one is there; the facade runs
`LibraryClear.open()` first, 3.11), (2) `get` the current `MemoirRecord`, (3) run the merge (4.2) against its
body, (4) `put` the record with `rev + 1`, written through the P1a pass-through rules, (5) `put` only asset
records that do not exist, `delete` those no longer referenced, (6) update `stats` and `lastWrite`,
(7) `delete` any tombstone for this id (a save after a delete is a deliberate new write). `remove` is one
transaction too: check `updatedAt` and `rev` still match (today's "This memoir changed. Review it before
deleting."), delete the record and its asset range, put a tombstone, append the id to the scrub list (3.6:
`imports.scrub`, or `meta['scrub']` until 4a has written `imports`).

### 4.2 How the rest adapts

| Piece | Change |
|---|---|
| `mergeDraftForSave` (`document.ts`) | **Needs a real change, not just a note.** It compares fields with `JSON.stringify`, treats `assets` as one field, and ends with `parseMemoir(merged)`, which rejects an asset without a `dataUrl`. In `save`, run it on *placeholder-ised* copies of `draft`, `base` and `stored`: replace every asset's and the audio's data string with `asset:<id>:<size>` (a non-empty string, so `parseMemoir` passes, and two assets are equal exactly when `id` and `size` match). After the merge, any asset whose data still starts with `asset:` is unchanged (keep its existing record); any other has real data from the draft and becomes a new asset record. Tests: two tabs editing different fields of one memoir, one tab adding a photo while the other edits text, a photo removed in one tab. **As built (3b):** the placeholder is `asset:<size>:<hash>` (the entry keeps its own `id`; the hash tells a same-length replacement apart), and the audio's is a `data:audio/x-memoir-asset;base64,...` string because `parseMemoir` only accepts base64 audio. Every stored reference the draft and base cannot supply is read back from the store before `recordFromEdit`, including data the parsed memoir cannot see (a link or an unknown kind of track that carries a data string), and a write that would hold a placeholder is refused. **Known limitation, for the UI phase:** when the draft changed the photo list (added or removed a photo), `mergeDraftForSave` takes the draft's whole list, so a photo another tab added meanwhile is dropped and its asset record released (not orphaned). This is today's behaviour in `App.tsx`; a per-photo merge of the list belongs to the UI phase. |
| Backup (`runLibraryBackup`) | Read with `library.each()` (one memoir in memory at a time) instead of one array. `createLibraryBackup` already packs per memoir; make it accept an async iterable. Sealed memoirs go in as envelopes with manifest version 2 (3.10). The whole-ZIP-in-memory step (`new Uint8Array(await file.arrayBuffer())`) is a separate limit and is listed in risks. |
| Restore | `merge()` loads only `{id, updatedAt}` for existing records; it loads a full existing memoir only when `updatedAt` is equal and `sameContent` is needed. `readLibraryBackup` still validates the whole file before anything is written, so `mergeLibrary`'s throw on an invalid memoir cannot trigger mid-way (it stays used here, unchanged, for restore). Each incoming memoir is written in its own transaction (a restore that fails half way keeps what it wrote; restore never deletes, so that is safe). Duplicate ids in a backup use the existing "add under a new id" rule. The no-change "wrote" result stays. |
| Delete all and marker | 3.11. |
| Search, Year, Month book, On this day | Use summaries. Search fields (`title`, `summary`, `notes`, `people`, `places`, `ownWords`, `feeling`, `sealedUntil`) are all in `MemoirSummary`. Month book export and the reel load memoirs one at a time with `load(id)`. The day colour hook (`useDayColour`) keys its cache by `id:size`, and uses `MemoirRecord.swatches` when present. |
| `storage-health.ts` | Add `readHeadroom()`, `classifyQuota(usage, quota)` and the reminder rule. Existing exports unchanged. |
| `App.tsx` | `commitArchive` has four call sites (save, delete, import one, restore). Move them to `save`, `remove`, `save`, `merge`. State holds `MemoirSummary[]`; Reader and Editor call `load(id)` on open. Notices show in Settings and as a quiet Library banner. |

**As built (3c).** `merge(incoming, options?, signal?)` returns `{ added, updated, unchanged, renamed, keptSealed,
hiddenSealed, skippedDeleted, restoredDeleted, report }` and no `memoirs` array (holding the library is what 4.3 avoids;
`report` has the summaries). It validates every incoming memoir first (`validateIncomingMemoirs`, the check `mergeLibrary`
makes), drops the reserved notice id, then takes the lock and one `readwrite` transaction per memoir. Hashing (including the
fingerprint used for repeats, below) is done before the lock. Inside the transaction it reads only that id's record (and its
tombstone) and never an asset: against a stored copy a `sameContent` check is not needed, because equal content has an
equal `updatedAt`, which is not newer. The old restore flow's sealed filters are applied against the library as it was when
the restore began (`keptSealed`, `hiddenSealed`; a stored record that is unreadable and carries a seal hides its id). Just
before a replace is written, the live record is checked again: if it now has a seal day and the copy has none (another tab
sealed it while the restore ran) the copy is kept out (`keptSealed`) and not remembered, so a later copy of the same id
is judged on its own. A stored record that is unreadable and carries no seal keeps its id and the copy goes under a new one.
`options.tombstones` is `'respect'` (default: a tombstone with `updatedAt >=` the copy's skips it, `skippedDeleted`; a newer
copy is added back and the tombstone deleted) or `'ignore'` (what an explicit restore passes, see 3.6: the copy is
handled as if there were no tombstone, the tombstone is deleted, and `restoredDeleted` counts it). `clearedAt` is not a
restore rule: restoring after Delete all is the point.

*A rerun reports unchanged.* Each copy that went under a new id (an unreadable unsealed stored record, or the second
different copy of one id inside the file) is remembered in `meta['restored-copies']` as `{ originalId, updatedAt,
fingerprint, newId }`, written in the same transaction as the copy. It is a separate list from `imports.renamed` (4b),
because that list makes a later edit of the copy a new memoir. Before a copy is added under a new id the list is looked up
by id, `updatedAt` and fingerprint (SHA-256 of the canonical memoir with each asset's data replaced by its size and hash); a
hit that still exists is `unchanged`, and one that was since deleted follows the tombstone mode above, coming back under
the id it had.

*A failure.* The error is the underlying one, unchanged (name and message; `classifySaveError` works on it), and carries
`error.mergeProgress = { added, updated, renamed, keptSealed, hiddenSealed, skippedDeleted }` (read it with
`mergeProgressOf(error)`) for what was written before it stopped. What was written stays, and running the restore again
finishes it. The progress is a non-enumerable property, and when the reason is not an object nothing is attached. 5a must
therefore **drop the "Nothing was changed" wording for restore**: a failed restore has usually changed something, and the
message says how much.

`each({ signal?, onSkip? })` reads the ids (`getAllKeys`, id order) once at the start, so it is a snapshot of the ids at
that moment (a memoir added later is not given, one deleted since is skipped), and then one memoir per step in its own
lock and read transaction; the lock is free while the caller holds the memoir. It never gives the notice id. It reports to
`onSkip`: `unreadable` (a key that is not a string too, by its text), `missing-assets`, and `missing-assets-partial`; one
deleted since the ids were read is skipped without a report. For the last one the memoir is
still given, without the entries whose bytes are missing, so a backup keeps the rest of it (`load()` still refuses such a
memoir). The envelope keys and unknown body fields do not reach the `Memoir` it gives, so they are not in a backup, which is
how backups are today. It rejects with `LibraryReadOnlyError` for a library this build cannot read.

*Salvage.* `salvage(items)` stores a value verbatim under the key `<kind>:<sha-256 of its canonical JSON>`, computed before
the transaction (`crypto.subtle`, or a plain fallback with the same output); an existing key is left alone. The canonical
JSON is injective for what IndexedDB can hold: typed arrays carry their type, `undefined` and `null`, `NaN` and
`±Infinity` and `null`, a Date and its string, a Map or Set (entries sorted) and an object, and holes in a sparse array are
all different, and object keys that start with `$` are escaped so a plain object cannot pass for a tag. A value that cannot
be keyed (a Blob, a function, a cycle) gets an `unkeyed-` key for that value alone, the SHA-256 of its source, its
position in the import and a description of its structure (a Blob by size and type, a cycle by how far it points up), so a
migration retry finds it again instead of storing another copy; the batch still goes through.
Each salvage write also puts a small summary (everything but `raw`: key, time, kind, source, reason, id, title) into `meta['salvage-index']` in the same
transaction (and `salvage` rebuilds the index with one cursor pass first if it is missing, is not a list, or lists fewer
records than the store holds, and lists a stored record it meets that the index lacks). `listSalvage()` and
`list().unreadable` read only that index, never a raw value, so a 10 MB archive in
salvage costs no read on every start. `readSalvage(key)` is the one deliberate read of the raw value. The title kept for a
sealed value is judged on the library's own `today()`. Nothing in the scrub task (3.6) is built yet.

**As built (5a)** (`library-facade.ts`, `library-facade-copy.ts`, `library-maintenance.ts`, `ui/StorageNotices.tsx`; tests in
`library-facade.test.ts`, `library-facade-copy.test.ts`, `library-maintenance.test.ts`, `ui/storage-notices-ui.test.ts`; the
callers are `App.tsx` and `backup-flow.ts`). The places where the build chose, the places where it differs from the text above,
and what 5b, 5c and 5d pick up:

- *Where the chooser lives (a deviation).* The task list says "`storage.ts` chooses". `library-clear.ts`, `library-imports.ts`
  and `library-migrate.ts` import `storage.ts`, so a chooser inside it would be a cycle. `storage.ts` stays the old layout,
  with one addition (`clearArchiveStorageLockHeld`, so Delete all can run under the lock the facade already holds, and the lock
  name from `archive-lock.ts`). `library-facade.ts` sits above both and exports the old names with the old signatures
  (`readArchiveWithReport`, `updateArchive`, `clearArchiveStorage`), so a caller changes one import line. `App.tsx` and the
  default reader of `backup-flow.ts` now use it. `getLibraryFacade()` is one facade per page (made again if `indexedDB`,
  `localStorage` or `navigator.locks` is a different object, as a test swaps them). `createLibraryFacade(options)` takes every
  outside effect, as the modules do.
- *The switch and Release A.* `MIGRATE = false`. With it off **and** no `memoir.library` **and** no v2 marker, the launch does
  not call `clear.open()` and creates nothing: the old layout works exactly as the build before it (rehearsal step 4 says "no new
  database"; a test compares the two on separate fake browsers). A look for the library that never creates it
  (`peekLibraryMeta` in `library-store.ts`: opens read-only and aborts `upgradeneeded`) tells the cases apart. Any other case,
  including a library that exists with the switch off (a device that came back from Release B), runs the full launch.
- *Looking for the library (`peekLibraryMeta`).* Where the engine has `indexedDB.databases()` and it does not list `memoir.library`, the
  answer is "absent" without opening anything; otherwise the library is opened without a version and the open is aborted if it would
  create. A database with **no meta store** (an engine that keeps the empty database after an aborted first upgrade) is "absent" too,
  not "unreadable": the real library makes all its stores in one upgrade, and reading the empty one as unreadable would make the
  next launch create the real library in Release A. A test pins the empty database, an engine without `databases()`, and one with it
  (the library is then not opened at all). **Cost and caching.** Each legacy read or write adds one look (a `databases()` call, or an
  open that is aborted where it is missing). The result is **not cached per tab**: another tab's migration can create and commit the
  library at any time, and this tab must see it inside its next lock (see below), so a cached "absent" would be wrong exactly when
  it matters. The cost is a few milliseconds on a device that never migrates. **Two guards (`lookLibrary` in the facade).** (1) An
  engine may list its databases incompletely, and trusting "absent" would send a Release A device that came back from B to the old
  record (the sentinel's notice memoir shown as the library, saves going into the old record). So when the listing says "absent" but
  the old live record is the sentinel (a library should exist), the answer is taken again by opening and aborting
  (`trustListing: false`). It is skipped with the switch on (`clear.open()` opens the library itself) and with a v2 marker (the pending
  Delete all decides), and nothing looks at `memoir.client` before `clear.open()` has had its turn. (2) Every look has a timeout
  (`peekTimeoutMs`, 5 s) after which it answers "unreadable", which is never authoritative: the in-lock looks run on every legacy
  operation, and a future format bump whose blocking connection never closes must not stall them all. A late answer closes its own
  connection. Tests: a `databases()` that omits an existing library, and an open that never answers.
- *Launch order (`start()`).* (1) no IndexedDB: the localStorage fallback, unless a v2 marker is there (then "Delete all not
  finished"); (2) the look above; (3) `clear.open()` before anything opens `memoir.client` or runs `migrate()` or `imports.run()`;
  (4) authoritative library: mode `v4`, `imports.run()`, then the read; otherwise mode `legacy`; (5) notices are read after the
  first read, because a notice names a memoir by the title that read learned; (6) with the switch on, `migrate()` runs in the
  background after the first view. The mode is decided per operation: **every legacy read and write (the launch read, `read`, `update`,
  Delete all) looks at `meta['library']` again inside the lock** and, if the library is authoritative by then, switches to `v4`,
  bumps `revision` (the app lists again) and does the operation there. Without this a read that waited behind the migration finds
  only the sentinel (a backup would hold only the notice memoir) and a launch read with `migrateLegacy` could write the old record
  over it. `refreshMode` bumps whenever it flips the mode. The tests pin the order with a `trace` seam of the facade options
  (`clear.open`, `clear.opened`, `old-read`, `migrate`, `imports.run`) and by the opens of each database.
- *A pending Delete all.* `clear.open()` failing with `PartialArchiveClearError` or `LibraryClearIncompleteError` is
  `clear: { kind: 'unfinished' }`; a v2 marker with no receipt and a library that cannot be opened is `cannot-open`. In both the
  views carry `clearPending` and no memoirs, a strict read (backup) throws, writes are refused, and `App.tsx` shows
  `StorageGateScreen` ("Delete all not finished", Try again = `retryClear()`) in place of the Library. `deleteAll()` returns
  `{ localKeysLeft }` and the app says "Delete all finished, but some copies on this device could not be removed." (dismissable).
  `superseded` and `sentinel-changed` from `imports.run()` / `migrate()` say nothing. `superseded` is another tab. `sentinel-changed`
  is "run again soon" (3.5): the facade runs the imports once more after `retryAfterMs` (3 s; the timer never keeps a process
  alive), up to three times in a row. `restart`, `retryClear` and `deleteAll` cancel a retry that is waiting: each begins again from
  its own state. The "Some copies could not be removed" line is the bar only (no toast as well).
  Delete all decides which layout to clear **inside the lock**: with no library at that moment (and no marker, switch off) it clears
  `memoir.client` as today; otherwise `clear.deleteAll()` clears both. A library another tab creates and commits after the lock is
  released migrates from a record that is already empty.
- *A library this build cannot open.* A newer format, or a `meta['library']` it cannot read, is `readOnly` and also a gate screen
  ("Update Memoir"); an authoritative library that cannot be opened at all is `readOnly: 'unavailable'` with Try again
  (`restart()`). A library that is not authoritative and cannot be opened falls back to the old layout, as the build before did.
- *Not authoritative means legacy.* While the migration has not committed, saves, restore and merge go to the old layout through
  `updateArchiveLockHeld` after a look at `meta['library']` under the lock, so `LibraryNotAuthoritativeError` is never what the
  person sees from a normal save; `describeStorageRefusal` words it ("still tidying") for the rare race.
- *The `updateArchive` shim on `v4` (4.1).* It reads everything (`list` + `loadResult`), runs the transform, then
  `library.save({ draft, base })` for each memoir that is new or changed and `library.remove` for each that vanished, and reads
  again. It is **not atomic**: a failure part way leaves what was written and attaches a non-enumerable `mergeProgress`
  (`{ added, updated, ... }`) to the error, the same property `merge()` attaches (3c). `runLibraryRestore` reads it with
  `mergeProgressOf` and says how many were saved and "Run it again to finish", never "Nothing was changed"; with no progress the
  old wording stays. Restore's 'replace'-style writes ride on `save` with the memoir the transform started from as `base`, which
  is exactly what the old transform-and-write did. The transform's `context.sealedIds` is rebuilt from the unreadable entries that
  have an id and either no title or a title that starts with the seal line (a sealed memoir that cannot be read is stored that
  way, 3.10), so a restore does not put a plain copy over one.
- *The notices (3.6, 3.11).* `state().notices` carries `old-delete-all` (Keep, Back up first, Remove all), `old-removed` (a list
  by title; a sealed memoir is "A sealed memoir", one this build does not know is "A memoir"; Keep, Remove) and `old-held`
  (Add them, Remove them, **no default and no focus**), plus `library-rebuilt` and `library-not-found` (Done). The words never
  say "you deleted" for an older build's Delete all: "An older version of Memoir cleared its copy of your library. Your memoirs
  are still here. Remove them from this device too?"; `old-removed` says "no longer in an older version's copy". Back up first
  is the ordinary backup (Settings' flow) and leaves the question open. Remove all opens the same confirmation as Delete all in
  Settings. `library-rebuilt` and `library-not-found` have no answer in the library, so Done is kept on the device in
  `memoir.notices-dismissed.v1` (`kind@at`), and does not touch the library.
- *The per-device gate (3.8).* Before the migration starts: an envelope in the old record or in `memoir.archive.v2` that has no
  build tag `w`, is not a sentinel, and was written within `GATE_DAYS` (14) holds the migration back, silently
  (`migration: { state: 'held-back' }`, drawn as nothing). "Try again" does not skip it. **The evidence is taken before the launch
  read** (old record and `memoir.archive.v2`) and kept (`launchEvidence`) until it is 14 days old: that read imports a newer
  localStorage envelope into the old record with the build tag and removes the key, which would erase it. (An earlier version of
  this note said the old record's own `updatedAt` is the evidence; that is true only when nothing was imported first.) Later runs
  (`maintain`, Try again) use the remembered evidence while it is recent, else look again.
- *Focus and screen readers.* Keep takes the focus **once per notice** (`focusOnce`, keyed by `kind@at`, page lifetime), only when
  it is the first question, not disabled, and the person is not in an input, a textarea or a select; no `autoFocus`, which fires on
  every mount (a tab switch, a notice that arrives after `maintain()`) and does nothing while the button is disabled. The gate
  screen is not itself an alert: only its message is (`role="alert"` on the paragraph), and its heading (`tabIndex=-1`) takes the
  focus when the screen appears. A known nit, left as it is: a notice that skipped the focus because the person was typing is marked as
  focused, so it never takes it later (a re-render that happened to follow the typing would otherwise move the cursor to Keep).
- *Maintenance.* `scheduleLibraryMaintenance` (called once by `App.tsx`): `maintain()` on focus and `visibilitychange`, at most once
  a minute and never twice at once (it is `imports.run()` on a migrated library, the gate and migration on an old one);
  `tidy()` (the scrub of 3.6) at the first idle moment and then daily. Nothing it does throws.
- *The migration while it runs.* It takes the library lock for the whole run, so a save on the old layout in the same tab waits
  for it. That is the 4a design; **5d and B should look at it on a large library** (a long wait on a save is a problem the
  lock-held variants cannot fix; the fix is a lock per batch, which is 4a's to change).
- *The two "For 5a" items of 4a and 4b.* (4b open question 2) done: the waiting and blocked migration lines say that, until the
  migration is done, "anything an older version saves stays in its own copy" (`library-facade-copy.ts`). (4a `status()`) **deferred
  to Release B**, on purpose: another tab's running migration is not shown in a tab on the old layout. `status()` is the lock-free
  read for that, but nothing migrates in Release A (the bar would never show), and the progress banner and its copy are B's (section 8,
  row 7). Until then such a tab simply moves to `v4` at its next operation (the in-lock check above) and lists again.
- *Not done in 5a, on purpose.* The migration bars (running, waiting, blocked, Try again) are drawn but never appear while the
  switch is off; they had no copy review yet (section 7 lists all the new lines in `library-facade-copy.ts`; reviewed in 5c, see As built (5c)). The fuzz drives the
  modules directly (`makePage`), not the facade; the facade builds the same parts with the same options, and a facade-level fuzz
  is not built.
- *For 5b (done, see As built (5b)).* Backup's default reader goes through the facade (strict, so a pending clear or a closed library never makes an empty
  file). `each()` and the async-iterable `createLibraryBackup` are still 5b's; restore should call `library.merge()` (per-memoir,
  with `mergeProgress` and the abort signal) instead of the shim's `save` loop, and then the "stopped part way" wording in
  `runLibraryRestore` can use `MergeOutcome` directly. The wording now says why it stopped (the `classifySaveError` kind, or the words
  of `describeStorageRefusal`) and whether running it again can help. **Two limits of the shim that `merge()` should remove:**
  (1) it ignores `derivedFrom` on `v4` (`save` has no such option; a restore's 'replace' is a plain `save`), so a restored memoir goes
  through the draft-and-base merge of 3b and not the "write as it is" of `merge()`; (2) a stored record that is unreadable and not
  sealed makes `library.save` throw `LibraryRecordError`, so a restore that includes that id stops there on every run. It is now worded
  ("A memoir in your library can't be read ... This isn't about storage space") and does not say "run it again", but only `merge()`
  (which counts it and goes on) lets the rest of the backup in.
- *For 5c (done, see As built (5c)).* `state().migration.blocked` is where a quota refusal of the migration shows today; the amber and red lines and the
  reminder (3.12, 3.13) are 5c's and should sit beside `StorageNotices`.
- *For 5d (done, see As built (5d)).* The debug page can read `getLibraryFacade().state()`; `peekLibraryMeta` is the safe way to look at the library from
  there. It should also print `indexedDB.databases()` next to a plain open of `memoir.library` on each engine, to show
  whether the listing is complete (the facade does not rely on it alone, see the two guards above).

**As built (5b)** (`library-facade.ts`, `library-backup.ts`, `library-ops.ts`, `backup-flow.ts`, `library-facade-copy.ts`, `App.tsx`; tests in
`backup-restore-v4.test.ts`, `library-facade.test.ts`, `library-backup.test.ts`, `library-fuzz.test.ts`). The places where the build
chose, the places where it differs from the text above, and what 5c and 5d pick up:

- *Backup is a stream.* The facade has a new `backup()` that gives `{ memoirs, find, finish }`. On `v4` it takes the strict checks
  from `library.list()` (a pending Delete all, a library closed to this build: nothing is made, the app is told why; the list
  reads the text of every record and the keys of the assets, never a photo), then `memoirs` is `library.each()`: one memoir per
  step, one lock hold per step. `createLibraryBackup` takes an array or an async iterable (`BackupMemoirs`) and gives the same bytes for
  both; the flow counts what the stream gave, so "There is nothing to back up yet." is said after the stream has ended, and a stream
  that fails says "Couldn't read your library. Try again." (`BackupReadError`). On the old layout `backup()` is the strict read, step for
  step, and hands the array over. **Not done:** the file itself is still built whole in memory (`runLibraryBackup` keeps the blob and its
  bytes; the ZIP writer is not a stream), and a restore still reads the whole file first, as 4.2 says (validate everything before
  writing). What 5b removes is the read of the whole library into the page (a test asserts that when memoir *k* is handed over, only the
  assets of the first *k* memoirs have been read).
- *What the backup says it left out.* `each()`'s `onSkip` feeds the outcome: a record that cannot be read is named as before (title, or "a
  memoir"), and a memoir that lost a photo or recording on this device is in the file without it and counted (`incomplete`, one new line
  in `describeBackupOutcome`). `list()` also names such a memoir as damaged, so `finish()` takes it out of the unreadable ones. The file
  format is unchanged: version 1, version 2 only when it holds a sealed envelope (S), and unknown fields are dropped from the
  copies in the file, as `parseMemoir` has always done.
- *The unsaved edit.* `backupSourceWithUnsavedMemoir` is `readArchiveWithUnsavedMemoir` for a stream, and it decides **when the stream
  gives the stored memoir**, against that copy (review round 1: a look with `library.load(id)` before the stream refuses a memoir that
  lost a photo, so the edit replaced a possibly newer copy, and it misses a save another tab makes before the stream gets there). The
  edit takes its stored memoir's place (merged by `mergeDraftForSave` when it has a base), or, when it cannot be merged and the stored
  copy is newer, goes in as a separate copy (the same `editCopyId`) next to the stored one; a stored memoir that is not given (new, or
  unreadable) means the edit goes in last. A stored memoir that already has the copy's id is replaced by the copy when one is made, and
  kept otherwise; the stream gives ids in key order, so it is met after the memoir it is a copy of, except when that memoir is not stored
  (a new edit): then it is held until the end and given. The library is not read for it. For an array it calls the old function, unchanged.
  **A stored copy that lost a photo is not merged into (review round 2).** `each()` says `missing-assets-partial` just before it gives
  such a memoir, and the facade's `BackupRead.isPartial(id)` passes that on. A merge against the trimmed copy would drop a photo only the
  edit still holds (the edit is the escape path after a failed save, so the file could have held the only copy). The edit stands whole
  in its place instead (and the file's memoir is then not counted "incomplete"), or, when the trimmed copy is newer, goes in beside it as
  the separate copy.
- *Restore is `merge()`.* `facade.restore(incoming, legacy, signal)`: on `v4` it calls `library.merge(incoming, { tombstones: 'ignore' }, signal)`,
  per memoir, and the flow's counts come from the `MergeOutcome` (added, updated, unchanged, renamed, `keptSealed`, `hiddenSealed`); the
  memoirs the app shows are read again afterwards. On the old layout it runs the old transform through `updateLegacy(..., 'replace')`,
  so with the switch off a restore writes the same bytes and takes the same locks as before 5b (the Release A test covers a
  backup and a restore now). If the library turned authoritative while the restore waited for the lock, it goes to the library.
  The shim's `update()` is untouched; a restore no longer uses it. **Both limits the 5a note listed are gone on this path:** a
  replaced memoir is written as it is (no pass-through of the stored memoir's unknown fields; record-level keys a later build put
  on the record stay, the stamp is this build's; a memoir the restore does not replace is not rewritten and stays byte for
  byte), and a stored record that cannot be read is left alone: a copy of the backup's memoir goes in under a new id, remembered
  (`restored-copies`) so that running the same restore again adds nothing, and a sealed one is never replaced (`hiddenSealed`).
  Restoring a memoir the person deleted brings it back (tombstones are ignored on an explicit restore, as the old restore did).
- *A restore that stops.* Each memoir is its own transaction, so a crash, a quota refusal or a closed tab leaves the memoirs before it
  written. The error carries `mergeProgress`; the flow says "The restore stopped part way. N memoirs were saved." and then why
  (the refusal's own words, or "There isn't enough room on this device. Free some space, then run it again."), and "Run it again to
  finish." when running it again can help (it does not for an unreadable stored record). The facade tells the app to list again when
  anything was written (`bump()`), and a read-back that fails after a merge that succeeded is still a success with the same bump.
  A rerun skips what is in already (counted `unchanged`) and finishes the rest: tested for a quota refusal and for a crash before
  and after a commit on a restarted page. **A Delete all that stops it says something else** (review round 1): from another tab, when
  its intent appears between two memoirs (`LibraryClearPendingError` with `mergeProgress`), the words are the ones of the cleared case,
  "Delete all started while this backup was being restored, so the restore stopped. Nothing from it will be kept in your library.", with no
  "saved" and no "run it again" (it is refused until the Delete all is done, and what was saved goes with the rest). From this tab,
  `RestoreCancelled.describe` still says "Nothing was restored because the library was deleted." when the deletion succeeded, but when it
  did not (or timed out) and the guard stopped the restore after memoirs were written it says "The restore stopped part way because Delete
  all was started. N memoirs were saved." from the error's `mergeProgress`.
- *Refusals.* A restore is refused while Delete all is pending (intent or a v2 marker with no receipt), before anything is written,
  and while the library is not authoritative it stays on the old layout (nothing is written to `memoir.library`; `library.merge` would
  refuse too). **A guard beyond the text, a judgment call:** `library.merge` reads `meta.clearedAt` in every step and ends
  the restore with `LibraryClearedDuringRestoreError` if it moved from the baseline, because a Delete all that finishes in
  another tab while a restore runs would otherwise be followed by the rest of the backup coming back into the cleared library. The
  words are "Delete all finished while this backup was being restored, so the restore stopped. Nothing from it is in your library."
  A Delete all in the same tab still stops the restore through `createRestoreGuard` (unchanged). **The baseline is the facade's** (review
  round 1): `lookClear()` reads the Delete all intent, the receipt and `meta['library']` in one look, and `restoreV4` passes that
  `clearedAt` to `merge` as `expectedClearedAt`, so a Delete all that finishes between the pending check and the first step is caught
  too (a baseline taken by the first step would have been the new value). Without the option the first step takes its own, as before, and
  that is also what happens when the look did not get the library's record (no database, an open error, a timeout, a record that is
  not there): `clearedAt` is then `undefined`, not `null` (review round 2; `null` means "never cleared" and, on a library that had been
  cleared, would have made the first step end the restore with a false "Delete all finished").
- *Two tabs.* The lock is taken per memoir, so a save in another tab can land between two memoirs of a restore: the restore decides
  each memoir against what is stored then, by `updatedAt`, as 3.9 says, and a save that lands between two memoirs or just before the
  restore writes a memoir is kept (an edit of a memoir the restore holds an older copy of, and a newer one, both tested in both
  orders).
- *Tests.* 36 new (1269 before, 1305 after, in the app suite). `backup-restore-v4.test.ts` (29): the round trip with photos, audio, names, a
  sealed memoir and an opened capsule, and the same bytes again; streaming; what is left out; refusals on pending Delete all and a
  newer format (also an empty library with Delete all pending); Delete all beginning mid-backup; the unsaved edit; replace as is and
  untouched memoirs byte for byte; unreadable stored records and the rerun; seals; quota part way and the rerun; a crash before and after
  a commit; nothing to write; refusal while Delete all is pending; Delete all finishing in another tab; a restore waiting behind
  another tab's migration, and a library that is not authoritative; two tabs; the same-tab guard; `mergeProgress`; read-back failure;
  a deleted memoir coming back. `library-backup.test.ts` (4): stream and list give the same bytes, a failing stream is closed, a
  skipped memoir, an empty stream. `library-facade.test.ts`: the Release A comparison now runs a backup, a restore of it that
  replaces a memoir with unknown fields, and a backup refused while the old database cannot be read, through `storage.ts` and
  through the facade, and compares every byte and every lock. **The plain side is the flows of the build before 5b**: `old-builds/pre5b/`
  holds `backup-flow.ts` and `library-backup.ts` from 31685f4, vendored with only the import paths changed (as `old-builds/step1` and `step2`
  are), so a change to the shared `createLibraryBackup` or to the flows shows as a difference (a test run confirmed it). `library-fuzz.test.ts` (3):
  the two runs with restores, and the shrunk scenario of seed 27 (see the fuzz bullet). Review round 1 added to `backup-restore-v4.test.ts`:
  a Delete all that lands between the restore's look and its first step, the two wordings above, and the unsaved edit against a memoir
  that lost a photo and against a save in another tab. Round 2 added three: the edit that holds a photo the stored copy lost (stands
  whole; beside a newer copy), a stored memoir with the id of the edit's copy (copy made, no copy made, new edit), and a restore whose
  look for a Delete all failed once on a library that had been cleared.
- *Mutation runs.* The behaviours above were broken on purpose, one change at a time, and the tests run: 29 changes to the code (a backup that
  reads the whole library first, `each()` without `onSkip`, tombstones respected, no pending Delete all check on restore or on backup,
  no `clearedAt` guard, no list-again after a partial restore, a partial memoir still named unreadable, `incomplete` not counted, the
  restored-copies memory not used, a restore that never takes the old layout, a backup of the old layout that is not strict, a
  restore of the old layout that does not replace, the lookup of the unsaved edit, a version 1 file for a sealed memoir, the flow's counts of sealed
  memoirs, an empty stream not noticed, and others). Five did not fail a test at first. Three got one (a deleted memoir coming back,
  and in the Release A comparison the old layout's strict backup and its replace). The other two are not behaviour a test can see: a
  restore that always asks the old layout first (it is told to switch and goes to the library, the same result), and the pending
  Delete all check in the backup's list (`each()` refuses a pending Delete all itself, so it is a second line of defence, kept; an empty
  library with Delete all pending is tested). Two more: the title cache of the old layout after a restore (`learnTitles`) is not observed
  by any test, and a guard in the backup stream for "a library that is not the person's copy" could not be reached (the facade only
  reads the library once it is), so it was removed. Review round 1: six more, all caught (no `expectedClearedAt`; the cancelled restore
  without its count; the pending-intent wording; the edit placed with a look that refuses a memoir that lost a photo, and with a look taken
  before the stream; a change to the shared `createLibraryBackup`, seen through the vendored side of the Release A test), and the oracle
  fix of the fuzz undone (see below). Round 2: seven more, all caught (the merge against a trimmed copy again; `incomplete` not reduced;
  the unseen baseline passed as `null`; and each of the four yields and holds of the copy-id clash: held never given, kept copy-id memoir
  not given after no copy, given beside a copy, not held).
- *The fuzz.* `newRestore` is a restore of a backup made from the library's own memoirs: one a version newer, one older, one new. After a
  run that finishes, the newer and the new one must be in the library (`restore-effect`; breaking the merge so that it never
  writes, or never adds, fails it), and a memoir the restore replaced may lose the fields only a later build knows (the one place
  `no-field-stripped` lets a replacement do so). It is drawn from its own stream and **off by default** (`genScenario(seed, { restore: true })`,
  `npm run fuzz -- --restore`), so every seed is the run it was; the unit test runs 30 seeds in each lock mode with it.
  **Opt-in, and why:** putting `newRestore` in the main weighted list changes the action drawn at every position, so every seed would be a
  different run (the 5.3 seed numbers quoted in 4d would mean something else); it is a separate stream instead, and the unit test runs it.
  Run with `--restore`: 1500 seeds `--no-stories` and 1000 default, both lock modes, with restores on, 0 failing.
  **Seed 27 was a gap in the 4d oracle, not a loss (fixed in review round 1):** with `newRestore` in the main list, seed 27 (`--no-stories`)
  failed `no-memoir-lost` on a sequence without a restore. In it the live record held `m1` twice (03-18 and 05-07); the migration kept
  the first and renamed the second to `37e0...`, `newSave` edited that copy, `newRemove` removed `m1`, and the scrub dropped the pre-v4 `m1`
  and the duplicate-id salvage copy (the `salvage: 1`). The library still holds `37e0...` with every field. Two oracle fixes, each enough alone
  and both right: `covered()` accepted a newer version of a renamed copy only for the notice memoir's id, and now accepts it for any
  renamed copy; and the scrub exemption compared the facts of `pre-v4` with the key of the old record (`memoir.archive.pre-v4`) while
  they are labelled `pre-v4`, so for them it never applied. **One part of the review's suggestion was not done:** limiting that exemption to
  versions no newer than the removal. It contradicts the 4d decision quoted below (the scrub takes a removed id out of every old copy,
  whatever the version), and with the limit seeds 101 and 119 (default generator, `--restore`) fail on a held snapshot's newer copy of a removed
  memoir, which the scrub drops on purpose. The shrunk scenario of seed 27 is in `library-fuzz.test.ts`; each fix alone is enough for it, so it fails only with both undone (it pins the case, not each fix).
- *For 5c (done, see As built (5c)).* Nothing was needed from 5b: quota, the reminder and `recordBackup` were as they were (a backup records its time as before, only when it
  delivered the file; the reminder still reads `memoir.last-backup.v1`). 5c added the share-sheet attempt time beside it.
- *For 5d (done in Chrome, see As built (5d)).* The debug page's size test can use `facade.backup()` as the real path to measure the peak of a backup. The two memory
  figures to look at on a device: a backup of a large library (the file is still built whole) and a restore of a large file (read whole).
  A streaming ZIP writer and reader are not planned; 8a and 8b change how much the app holds and may make them worth it.
- *Not done, on purpose.* The copy review (the new "in the backup without a photo" line and the Delete-all-during-restore message; **done in 5c**, the first line was reworded, the second kept); a
  facade-level fuzz (the restore action drives `library.merge` as the facade does, not the facade); surfacing `restoredDeleted` (a deleted
  memoir that came back is not said, as before); a Web Lock around the whole restore (the per-memoir lock is the design).

**As built (5c)** (`storage-health.ts`, `storage-health-copy.ts` (new), `storage-effects.ts` (new), `save-problem.ts`, `backup-flow.ts`,
`library-facade-copy.ts`, `ui/LibraryBackupBar.tsx` (new), `ui/NoticeBar.tsx`, `ui/SettingsScreen.tsx`, `ui/ArchiveScreen.tsx`, `App.tsx`; tests in
`storage-health.test.ts`, `storage-effects.test.ts` (new), `storage-health-copy.test.ts` (new), `copy-review.test.ts` (new),
`ui/storage-health-ui.test.ts` (new), `storage-health-wiring.test.ts` (new), `save-problem.test.ts`, `backup-flow.test.ts`,
`library-facade.test.ts`). The places where the build chose, the places where it differs from the text in 3.12 and 3.13, and what 5d and
Release A pick up. Review round 1 changed several things below; they say so.

- *What it reads.* 5c touches only `navigator.storage` (`estimate()`, `persisted()`, `persist()`) and `localStorage`. It never opens a
  database and never takes a Web Lock, so it works the same on the old layout and on the library. Three new `localStorage` keys, all
  ignored by older builds: `memoir.last-backup-attempt.v1`, `memoir.reminder-since.v1`, `memoir.space-snooze.v1` (the 7-day snooze of
  3.13 keeps its own key, `memoir.backup-snooze.v1`, as before).
- *Where the logic lives (review round 1).* Everything `App.tsx` does with storage for 5c is a plain function in `storage-effects.ts` with the
  browser's storage, the clock and the setters handed in: the read of `persisted()` at launch, the question to the browser after a save,
  keeping and forgetting the first-sight time, the attempt recorder, what the screen takes from a backup's outcome, the dismissals, the read of
  the room left, the plan with the first-sight time read from the store, and the focus moves. `App.tsx` only calls them, **and hands over
  the state whole (review round 2)**: the list, the facade's state and the load-failed ref go to `syncReminderSince` as they are; the times
  and dismissals the reminder reads (`lastBackupAt`, `lastAttemptAt`, the two snoozes) are one value (`ReminderMarks`) that
  `recordBackupOutcome` and `dismissBar` return the update for, and `dismissBar` takes the plan itself, so it always dismisses the bar the plan
  chose. Nothing in a call in `App.tsx` is a value it made up, so there is no field to get wrong there.
- *Early warning.* `judgeSpace` gives amber at 70% of quota used or less than 200 MiB free, red at 90% or less than 50 MiB free
  (`SPACE_AMBER_RATIO`, `SPACE_RED_RATIO`, `SPACE_AMBER_FREE_BYTES`, `SPACE_RED_FREE_BYTES`). `readSpaceStatus` never throws: a missing
  `navigator.storage`, a missing `estimate`, one that throws, one that does not answer within 2 s (`ESTIMATE_TIMEOUT_MS`), one without
  numbers and a quota of 0 all give "unknown", and unknown shows nothing. **The 2 s limit is on every read of the browser's storage
  (review round 2):** `readStorageHealth` (and so `readSpaceStatus` and the read at launch) waits at most 2 s for each of `persisted()` and
  `estimate()`, and asks both at once, so it never takes longer than 2 s; an answer that did not come in time is "cannot tell". This read
  feeds the bars and Settings only; nothing waits on it except itself. **The two absolute thresholds only decide on small quotas** (below about 667 MB for the 200 MB line, about 500 MB for the
  50 MB line); above that the ratio comes first. That is the text's rule kept as written, and 5d's device numbers are what can say whether it
  is right.
- *Where it shows.* Library: one bar at a time, from `pickLibraryBar`, in this order: red, amber, the 100 MiB large-library nudge (P1b), the
  backup reminder. All four are one component, `LibraryBackupBar`, on `NoticeBar`. Amber is the plain bar. Red uses the error colour
  (`NoticeBar` has a new `danger` prop, class `is-alert`) and is the only colour in 5c (docs 16). **Neither is `role="alert"`**: they are
  `region`s, so a screen reader does not read them again at every launch. Buttons are "Back up" (disabled while a backup runs) and "Not
  now". The bar never takes the focus when it appears. **Focus when it goes (review round 1):** "Not now" moves the focus to the Library
  heading first if it was inside the bar, and "Back up" remembers that it was, and if the bar clears when the backup is done and the focus is
  on nothing, the heading gets it (`releaseFocusFromBar`, `returnFocusToLibrary`; the heading is `h1#library-heading`, `tabIndex={-1}`,
  not a tab stop; focus that went anywhere else is never taken; **both move it with `focus({ preventScroll: true })`, review round 2**, so
  the page does not jump). Settings: the line "Storage is getting full." or "Storage is almost
  full." with its body (a plain paragraph, no live region), the line "About 41 MB used. About 2.1 GB of space left.", and the reminder line,
  under "Last backed up ...". `planStorageUi` decides all of it from plain values: the view must be the library, the archive loaded, no
  save problem showing, and a library with at least one memoir (an empty library gets no low-storage bar and no reminder).
- *A save is never refused beforehand (review round 1, M1; a deliberate deviation from 3.12's "refuse before writing").* The first build of 5c
  refused a save inside `queueArchive` when the free room was under its new bytes times 1.3. It was taken out. A save always attempts the write
  and lets the browser decide: on the old layout a save is one all-or-nothing IndexedDB transaction, so the browser's own `QuotaExceededError`
  already gives "nothing written, draft kept" and the existing notice ("There isn't enough room on this device." with Save to a file and
  Not now). The check added false refusals and a wait: (a) the 1.3 band refuses a save that would fit; (b) `estimate()` is wrong on some engines
  (coarse, or counting more than the origin can use) and a wrong "no" cannot be got past; (c) the new bytes were counted against
  `session.base`, which is null for a memoir that is already stored but opened another way, so a typo fix on a memoir with 80 MB of photos
  counted all 80 MB as new and could be refused; and (d) it waited on `estimate()` for up to 2 s before every save with photos. **The hard
  refusal is deferred until 5d shows `estimate()` can be trusted on each engine, and then only for the library layout** (where a refusal
  before the write can save the lock and the work of a big transaction). What stays: `checkRoomForSave` (advisory, never throws, "yes" for
  anything it cannot know, nothing calls it) and `estimateNewAssetBytes`, **fixed** so that a photo is never new when either the stored copy
  or the session's base has it (`estimateNewAssetBytes(memoir, base, stored)`), so they are right when they are used. `assertRoomForSave`
  and the line in the save step are gone, and a test fails if `storage-health.ts` exports anything named `assert...` or `App.tsx` names the
  room check.
- *Persistence ("denied" means "not persisted"; review round 1, m4).* The result of `persist()` is kept after the first successful save, and
  a `persisted()` of `false` at launch counts too: `isPersistenceDenied`. So "denied" here means **not persisted**, whatever the reason: never
  asked, or Chrome's silent `false` for a site it does not rate as important (Chrome gives no prompt and often says no). **Most Chrome users
  will therefore get the 14-day reminder and the line "This device may clear your saved memoirs if it runs short of space."** That is a
  decision: the browser may clear storage under pressure whether or not anyone said no, and a backup is the answer either way. The line
  does not claim the person refused anything (a test checks it), and it is a plain "may", not a warning.
- *Reminder.* `evaluateBackupReminder`: it shows when the library has changed since the latest of last backup and last share-sheet attempt, and
  each holds the reminder off for its own time counted from itself: a saved backup and the first sight of the library for 30 days (14 when
  not persisted), **a share-sheet attempt for 14 days (review round 1, m3)**, because it may have been cancelled in the sheet and the app
  cannot know. The first-sight time is the new `memoir.reminder-since.v1`, written at the first launch with a memoir
  (`ensureReminderSince`). **It is cleared whenever a loaded library is seen empty (review round 1, m1)**: Delete all in this tab, an
  older build's Delete all, a clear that finished at launch, or the last memoir removed one by one; but not while the empty list may be
  wrong (the library failed to load, its size is unknown, records are damaged, a Delete all is pending, the library is read-only). "Changed
  since" is the latest memoir `updatedAt`, **measured from the last saved backup, never from a share (review round 2)**: a share may have
  been cancelled, so a library that was never saved as a backup is still reminded 14 days after a share, edited again or not. **A library
  with no saved backup always counts as changed** (a share alone never silences the reminder for good); with a saved backup, changes are
  measured from it. **A time later than now plus 5 minutes counts as now (review round 1, m2)**, so a memoir saved
  on a device whose clock ran ahead does not stay "newer than every backup" for ever. Dismissing writes the 7-day snooze. The same line in
  Settings ignores the snooze: the snooze is for the bar. Wording: "Your last backup was 12 days ago." / "You last shared a backup 12 days
  ago." / "Your library hasn't been backed up yet.", then "A backup keeps your memoirs safe." (or, when not persisted, "This device may clear
  your saved memoirs if it runs short of space. A backup keeps them safe."). In Settings the second sentence "Your library has changed
  since then." comes first.
- *The share sheet is an attempt, not a backup.* On Android and iOS the share sheet cannot say whether a file was kept, so the flow
  (`backup-flow.ts`, `recordAttempt`, outcome `attemptedAt`) records the attempt time and not the backup time, as the text of 3.13 says.
  Settings keeps "Last backed up ..." as it was **and, when a share came after the last backup, adds a line under it: "You last shared a
  backup 12 days ago." (review round 1, m7: the first build showed only the later of the two, so a share hid the time of the last real
  backup)**. A download still records the backup time. Both are recorded only after the file was delivered. **Follow-up, not done here
  (m3):** on iOS the share sheet's `completionWithItemsHandler` says whether the person finished or cancelled, and the Android intent
  can say a little; passing that up would let a cancelled share record no attempt. It is native code that this container cannot build or
  test, so the 14 days above stand in for it.
- *Deviations from 3.12 and 3.13, with the reason.* (1) **A save is never refused beforehand** (above). (2) **No "Free space" button.** The
  app cannot free space on the device; the text says how ("free some space on this device or remove memoirs you don't need"), and Back up
  is the button. (3) **The reminder's baseline is first sight of a library in `localStorage`**, not `library.createdAt`: the old layout has
  none, and v4's is the time of the migration, which says nothing about when the person started. (4) **"Changed since" is the latest memoir
  `updatedAt`**, not `meta.lastWrite`: it is the same on both layouts and a deletion is nothing to back up. (5) **`meta.stats` is not
  used.** The app counts with `estimateArchiveBytes` over what it holds; 8a, which stops holding everything, must switch the Settings line
  and the large-library nudge to `meta.stats`. (6) **A share holds the reminder off for 14 days, not 30** (above).
- *Not covered: a quota refusal of the migration, and restore and import (review round 1, m9).* The amber and red logic is for what the device
  says about space. A migration that is refused for quota is `state().migration.blocked` and has its own wording and Try again (4a, 5a);
  tying it to the amber and red bars is **deferred to Release B**, where the migration runs (with the switch off it never shows). Restore and
  import are not checked beforehand either: they already handle `QuotaExceededError` and say how far they got (5b). That matches the save
  now: nothing in the app asks the browser for room before a write; the bars only say that room is getting short.
- *With the switch off (Release A).* Unlike the migration bars, the 5c line and bars **do show** in Release A: they read only the
  browser's estimate and `localStorage`. Nothing creates `memoir.library` and nothing takes a lock (two tests in `library-facade.test.ts`
  against the pre5b flows: the reads touch no database and no lock; a share-sheet backup differs from the old flow by exactly one
  `localStorage` key). A rollback to an older build leaves three unused keys behind and loses nothing. A save now behaves exactly as it
  did before 5c (the room check is gone).
- *Copy review (section 7).* The list, with what was done for each item, is in section 7. The lines reworded in 5c (old -> new):
  - the `old-delete-all` title "An older version cleared its copy" -> "An older version of Memoir cleared its copy of your library." and its
    body "An older version of Memoir cleared its copy of your library. Your memoirs are still here. Remove them from this device too?" ->
    "Your memoirs are still here. Remove them from this device too?" (the bar showed the first sentence twice);
  - `old-held` `older-than-clear`: "Memoir found N memoirs that were on this device before you deleted everything, because an older version
    was still open. Add ... back, or remove ...?" -> (first build) "An older version of Memoir was still open when you deleted everything,
    and it still has N memoirs. Add them back, or remove them?" -> (review round 1) "An older version of Memoir saved N memoirs after you
    deleted everything. Add them back, or remove them?" ("you deleted" is right here: it is this build's own Delete all);
  - "could not be removed" -> "couldn't be removed" (`LOCAL_KEYS_LEFT_NOTICE`) and "could not finish" -> "couldn't finish" (the Delete all
    refusal);
  - the backup's incomplete line "... without a photo or recording that is missing from this device." -> (first build) "N memoir(s) is/are in
    the backup without some photos or recordings that are missing from this device." -> (review round 1) "Some photos or recordings of N
    memoir(s) aren't on this device, so they're not in the backup." (singular and plural);
  - the new low-storage lines: (first build) "Room is getting low." / "Room is almost gone." and "... of room left." -> (review round 1)
    "Storage is getting full." / "Storage is almost full." (bodies unchanged: they already said "space"), the label "Low room" -> "Low
    storage", and the Settings line "About 2.1 GB of space left." / "No space left." / "Almost no space left."; the not-persisted line
    "... if it runs short of room" -> "... short of space".
  A copy test (`copy-review.test.ts`) checks every line of 5a, 5b and 5c against the docs 16 rules (no exclamation marks, the banned
  words, sentence case, no "archive", no "you deleted" for an older build's Delete all, no sealed memoir named, buttons are verbs).
- *Tests.* 94 new (1305 before, 1399 after, in the app suite). `storage-health.test.ts` (8 -> 44): the thresholds at both edges on a small and
  a large quota; `navigator.storage` missing, `estimate` throwing, hanging, lacking numbers, quota 0; the advisory room check (edges, zero
  bytes, no timeout hang) and that nothing in the module refuses a save; `persist()`; the reminder with a fake clock over weeks (30, 14,
  changed since, a share holding 14 days, a backup 30, first sight, snooze 7 days, a snooze with a future time, the low-storage snooze
  coming back at a worse level); `latestChange` and a future time; `pickLibraryBar` and `planStorageUi`; the status lines.
  `storage-effects.test.ts` (17, new in review round 1, extended in round 2): each effect of `App.tsx` against fakes: `persisted()` at launch and `persist()`
  after a save (granted, denied, cannot say, an answer that came late), first sight (one memoir is enough, not moved by later looks), a
  library seen empty forgets it and each doubt that stops that (count unknown, damaged, load failed, Delete all pending, read-only),
  Delete all, the attempt recorder, what the screen takes from a backup outcome (a share, a download, a failure, a refusing store), the
  dismissals per bar, the room read, the plan reading its first-sight time from the store, and the focus moves (with `preventScroll`).
  `storage-health-copy.test.ts` (10), `copy-review.test.ts` (10), `ui/storage-health-ui.test.ts` (13: roles, no focus, buttons, both Settings
  lines, no live region on the low-storage line, the heading's id), `storage-health-wiring.test.ts` (1), `save-problem.test.ts` (+2),
  `backup-flow.test.ts` (+3: the share sheet records an attempt, a download a backup, the attempt only after delivery),
  `library-facade.test.ts` (+2, Release A). **`App.tsx` still has no DOM test harness.** What remains in it is wiring: which function is
  called and with which setter. `storage-health-wiring.test.ts` is the one source-contract test left, and asserts only that `App.tsx` calls each
  function of `storage-effects.ts` and never names the room check. (The first build had eight string matches on the source; three behaviour
  changes passed all eight and a rename failed them.)
- *Mutation runs.* About 80 changes to the code and the copy in the first build, all caught, and in review round 1 forty-seven more against
  the effects and the new rules, one at a time, each run against its tests and restored. Caught: first sight only above 1000 memoirs, an
  invented first-sight time, an empty library that keeps its first sight, an unsettled empty list that clears it (five doubts, each on its own),
  Delete all that keeps it, an attempt recorded as a backup, a failed backup applied, the attempt, the backup time or the snooze not given,
  low-storage dismissal on the wrong snooze or level, a late room answer applied, the launch read inverted, the answer to `persist()` ignored,
  focus moved from anywhere, focus taken from elsewhere, focus restored when the bar did not have it, the share holding 30 days or not at all,
  a future change time kept or the skew not allowed, the shared line always shown, `estimateNewAssetBytes` ignoring the stored copy or the base,
  a live region back on the Settings line, the shared line dropped, the heading without id or as a tab stop, and nine in `App.tsx` (the room
  check back, and each call to `syncReminderSince`, the attempt recorder, `applyBackupOutcome`, Delete all's forget, `dismissBar`, both focus
  moves and the persist question removed). **Two did not fail and are the same program:** the plan reading `readReminderSince() ?? lastBackupAt`
  (a backup already counts from its own time, so using it as the first-sight time changes nothing), and a no-op edit to `describeSharedStatus`.
  The plan can no longer be given a first-sight time by `App.tsx` at all (`planStorageUiFromStore` takes none).
- *Review round 2 mutations.* Fourteen more, all caught (a fifteenth, reverting the baseline for a library with no saved backup to first sight,
  is caught by the test of a never-backed-up library untouched since first sight that shares once and is reminded on day 14 and not before) (the four call-site changes of the review, as the closest equivalents now that the
  call sites hold no made-up values: the load-failed flag fixed to true, the two outcome fields swapped, the dismissal fixed to the reminder bar,
  and the list reduced above 1000 memoirs; a share hiding changes, the baseline with no first sight or none at all; focus without
  `preventScroll` in both moves; the timeout missing on `estimate()`, on `persisted()`, not passed on by `readSpaceStatus`, and the two
  questions asked one after the other). The call-site ones are caught by the one source-contract test, which now pins the exact argument text of
  `syncReminderSince`, `dismissBar`, `onNotNow` and `recordBackupOutcome`; that is the weakest kind of test, kept to the four calls that
  carry state.
- *Not done, on purpose.* A switch in Settings to turn the reminder off (open question: 3.13 says "never blocks", the snooze is the
  only control); the privacy sentence in Settings (5a to 5c wrote no new sentence about what is stored, so there was nothing to review;
  `privacy.ts` is untouched); a toast or a second line when a save is refused (it is the browser's refusal and the existing notice words it);
  the restore's line "renamed ... new id" in `describeRestoreOutcome`, which predates 5b and still says "id" (seen, left); the iOS
  and Android native change for the share result (above); the thresholds themselves, which wait for device numbers (below).
- *For 5d (done in Chrome; the other engines need a device, see As built (5d)).* Print `estimate()` usage and quota and `persisted()` on each engine and each store (Chrome, Safari, Firefox, Electron,
  both WebViews): they settle whether 70% / 90% and 200 / 50 MB are right, in particular on iOS (where `estimate()` may be coarse or
  missing) and where a quota is a share of free disk (the absolute lines only matter on small quotas). Also print how long
  `estimate()` takes and whether it is right after a large write: both decide whether the refusal before a write (deferred above, library
  layout only) can ever be turned on. **Neither `checkRoomForSave` nor `estimateNewAssetBytes` is used by anything in Release A** (no
  save calls them, nothing in the UI shows them): they are written, fixed and tested, and wait for this decision, so 5d is where they
  first run against a real browser. The amber and red read waits on `estimate()` for at most 2 s, but no save waits on it.
- *For Release A (6).* In the rehearsal: simulate a small quota (devtools "Simulate custom storage quota") and see amber and red, and that a
  save is still attempted and the browser's own refusal gives the existing notice; set the three `localStorage` keys by hand to see the
  reminder at 30 days (14 after a share, 14 when not persisted); check on Android and iOS that the share sheet records an attempt, shows
  "You last shared a backup ..." and does not change "Last backed up"; check that an older build ignores the new keys. For 8a:
  `meta.stats` replaces the count in `App.tsx` (see deviation 5).

**As built (5d)** (`storage-check/` in `app/src/memoir/`: `StorageCheckEntry.tsx` (lazy), `StorageCheckPage.tsx`, `route.ts`, `scratch-names.ts` (new),
`scratch.ts`, `scratch-env.ts` (new), `leftovers.ts` (new), `plan.ts` (new), `real-look.ts` (new), `checks.ts` (new), `memoirs.ts` (new),
`library-check.ts` (new), `run.ts` (new), `measure-core.mjs` (shared with `tools/storage-measure/measure.mjs`), `fake-scratch-idb.ts`; `main.tsx`;
`app/scripts/storage-check.mjs` (new); tests in `run.test.ts` (new), `checks.test.ts` (new), `plan.test.ts` (new), `leftovers.test.ts` (new),
`scratch.test.ts`, `measure-core.test.ts`). The places where the build chose, what it measured, and what still needs a device. A first, smaller page (the 4
size steps and the lock test) was in the line this branch came from; this phase extended it. Review round 1 changed several things below (the
shadowing of the page's globals, the room rule, the cleanup in the app, the look at the real databases, the memory figures); they say so.

- *Entry.* Only on load with `#storage-check` (`route.ts`, an exact match on the hash); `main.tsx` decides once, so the running app never
  opens it, and a `hashchange` or `popstate` away from the page reloads into the app. The page is a lazy chunk (`StorageCheckPage-*.js`, 51.7 kB,
  18.5 kB gzip) and is not loaded in a normal launch. Nothing in the app links to it. The one thing the app does for it is the cleanup below.
- *Scratch only.* Every database the page opens is one of the `memoir.storage-check*` names. `scratch-names.ts` holds the names and a guard that refuses to
  open or delete any other name (the real `memoir.client` and `memoir.library` are named in that file only; a source-contract test pins this).
  The library code is run on **stand-ins**: `createRenamingFactory` maps `memoir.client` to `memoir.storage-check.client` and `memoir.library` to
  `memoir.storage-check.library` beneath the guard (any other name throws); `localStorage` is an in-memory `Storage` (`createMemoryStorage`); and the Web
  Lock names get the prefix `memoir.storage-check.` (`createTimedLocks`, which also times queue, grant and release, and takes both forms of `request`).
  On open the page lists databases (where `databases()` exists) and deletes every scratch one it finds, plus the ten known names where listing is
  missing; after each section it deletes again and prints how many requests were made.
- *The page's own globals are shadowed during the library check (round 1, MAJOR).* The first build passed the stand-ins to the migration and the facade
  and called that "scratch only after the migration". That was wrong: the facade goes to the **old layout** whenever its look at `memoir.library` is not
  "authoritative" (an open error, or the 5 s timeout of `lookLibrary`), and that path (`readArchiveWithReportLockHeld`, `updateArchiveLockHeld`,
  `assertNoClearPending` in `storage.ts`) reads `window.indexedDB`, `window.localStorage` and `navigator.locks` itself. The reviewer made the look fail,
  and the backup read the person's real memoir, the restore ran the old restore on the real `memoir.client` without the app's lock, and with no real
  database present it created `memoir.client`. Now, for the whole of `runLibraryCheck`, `shadowGlobals` replaces those three properties on the page's
  `window` and `navigator` with the renaming factory, an in-memory storage and the prefixing Web Locks, and puts each back in a `finally` (an own
  property is redefined as it was, an inherited one is just deleted; checked in Chrome: during the run `window.indexedDB` is not an `IDBFactory` and
  `navigator.locks` is an own property, after it the descriptors are the original ones). So even the legacy path lands in the scratch databases, and
  a name that is not the app's two is refused. On top of that the backup and restore stop, and say so, when `facade.state().mode` is not `v4` after
  `start()` (they would be measuring the old layout), and the facade is waited on (`whenIdle()`) before the scratch databases are deleted. The test
  makes the scratch library's no-version open fail after the migration and asserts that nothing opens, creates, reads or deletes `memoir.client` or
  `memoir.library`, that no database exists afterwards, that the page's `localStorage` is neither read nor written, and that the page's properties are
  the very objects they were; it fails without the shadowing, and a second one fails if the globals are not put back. Without a `scope` (the page's
  `window` and `navigator`, read once in `browserEnv`) the library check does not run.
- *The one look at the real databases* (`real-look.ts`, read only): `plainOpen(name)` opens with no version and aborts in `upgradeneeded`, so a database
  that is absent stays absent; the answer is printed next to `indexedDB.databases()` with the verdict complete, INCOMPLETE (a database that opens but is
  not listed) or STALE (listed but absent), and `peekLibraryMeta(..., {trustListing: false})` shows what the facade would see. The listing is read again
  after, and a WARNING is printed if the look changed it. **Round 1 narrowed it (minor 1):** an aborted open of a database that does not exist can still
  leave an empty version-1 database behind on some engines, and for `memoir.client` that breaks the old layout (`openArchiveDatabase` then opens at v1
  with no `upgradeneeded`, the archive store never exists, every old-layout save fails). So `memoir.client` is opened only when `databases()` lists it, an
  unlisted `memoir.library` only when `memoir.client` is listed (the INCOMPLETE case that matters), and where there is no usable listing the look does
  only what the facade does, the aborted open of `memoir.library`, and never `memoir.client`. On a fresh profile that means nothing is opened and the
  report says "nothing to compare". The page deliberately does **not** read `getLibraryFacade().state()`: that would start the app's facade, which
  opens the real databases (and, on the old layout, can write); the look above is the read-only equivalent.
- *Room for the checks (round 1, MAJOR 2).* The checks write to the person's own quota. A tab killed by the OS during the size probe can leave up to
  120 MiB (160 MiB with the checkbox) behind, one killed during a migration about twice the old record (about 250 MB at 120 memoirs). So
  before the estimate check, the library measurement, the migration check and the size probe, `plan.ts` works out the most the check will write, prints it
  with the quota and usage from `estimate()`, and lets the check run only if the room left is at least 3 times that. A check that does not fit is made
  smaller (the memoir count steps down 120, 100, 50, 25, 10, 5; the size probe drops its largest steps) and says so, and one that cannot be made to fit
  is "NOT RUN" with the numbers. Where `estimate()` gives no quota there is nothing to compare: the page asks (`window.confirm`) and no answer is no.
- *Cleanup of leftovers (round 1, MAJOR 2).* Leftovers stay until the page is opened again, which may be never, so after a launch the **app** removes
  them: `main.tsx` calls `scheduleScratchLeftovers`, which waits 8 s and an idle callback and then asks `indexedDB.databases()` for names that are
  `memoir.storage-check` or `memoir.storage-check.*` and deletes those through the guard. It never opens a database, never guesses a name (where there is
  no `databases()` it does nothing at all), and cannot name the real two (the guard throws, and the test hands it a listing that names them). It leaves
  everything alone while a storage-check page is open anywhere (that page holds the Web Lock `memoir.storage-check.page-open`; the cleanup asks with
  `ifAvailable`). It is `leftovers.ts`, which imports only `scratch-names.ts`, which imports nothing at run time; a test pins both import lists. In
  Chrome with 30 MB in a `memoir.storage-check.wall` and lookalike and other databases beside it: at 3 s after launch nothing had changed, at 11 s the
  scratch ones were gone and the others stayed, the storage-check chunk was not requested, and the one long task of the launch (87 ms at load) had no
  companion near 8 s. The page also asks for every scratch database to be deleted on `pagehide` (not when the page goes into the back/forward cache), best
  effort, and each section still deletes its own in a `finally`, on Stop and on errors.
- *What the page runs* ("Run everything", in this order, or each part alone; "Stop" ends at the next step): the cleanup and the lock test (six
  behaviours; the page itself holds one lock, so `locks.query()` shows `held 1`); `estimate()` and `persisted()`; the listing check, on the real
  databases and on a scratch database that is created, closed, upgraded and deleted; the 5c check (`estimate()` timed five times, then a 32 MB random
  write sampled at 0, 250, 1000 and 3000 ms and again after deleting it, `judgeSpace` and `checkRoomForSave` against the live numbers); the
  measurement of today's layout against the new one (before the migration check: see the open question below); the migration of a scratch copy of an
  old record (N memoirs of 10 photos, 100 to 107 KB each) with reconcile off, on the Web Lock and again on the lease; `facade.backup()` and `facade.restore()` on the
  migrated scratch library (the real `runLibraryBackup` and `runLibraryRestore`), the restore **twice** (round 1, minor 3): into the library that already
  has every memoir (the merge finds each unchanged and writes nothing) and, after `facade.deleteAll()`, into the emptied library (every memoir is
  written); and the value-size wall. The scratch migration stops at the migration module and builds the facade over the migrated library, because the
  facade cannot be pointed at scratch before the migration (`storage.ts` reads the globals); the shadowing above is what makes that path safe too.
- *Memory figures (round 1, minor 2 and 4).* The migration run now samples the JS heap too (before it, after a collection, and the highest sample). The
  baseline before the backup is the figure after a collection with the library read as the app reads it, and **it does not contain the library**: the photo
  strings sit outside `usedJSHeapSize` (8 MB there against about 27 MB held), so the lines say it is the baseline for the rises, not the size of the
  library. The sampler is a 50 ms timer, so a peak inside one long synchronous stretch (a stringify, a clone, the parse of the file) is missed: every peak is
  "at least that high". The script therefore also samples the resident memory of the **page's renderer process** (the largest `--type=renderer` process
  of the profile), beside the sum of all the browser's processes, which is the less specific figure and is kept for comparison.
  `measureUserAgentSpecificMemory` was not used (it needs a cross-origin isolated page).
- *The wall.* 8, 16, 32, 64, 96, 120 and 128 MiB (the sizes are an input of `run.ts`); 160 MiB is the opt-in checkbox; it stops at the first failure.
  It writes one string with one byte a character (the shape of the app's record) and then one typed array, because the two clone differently.
- *Output.* A text area with plain lines, a "Copy results" button, and `data-state` and `data-finished` on `main` for the script.
- *The script.* `app/scripts/storage-check.mjs` (not in `npm test`). Run it from `app/`: `npm run build && NODE_PATH=$(npm root -g) node
  scripts/storage-check.mjs --memoirs 120 --heavy` (Playwright is a global, as in the other scripts; nothing is installed). It serves `dist` on
  127.0.0.1, starts a plain `chrome --headless=new` with a temporary profile, `--enable-precise-memory-info` and `--js-flags="--expose-gc"`, drives it over
  CDP, clicks the button, waits for `data-state=ready` and writes the text area to `--out` with `# ` header lines (browser version, time taken,
  quota note, and the page's renderer process and all processes, from `/proc`). Flags: `--memoirs N`, `--heavy` (the 160 MiB
  step), `--quota MiB` (CDP `Storage.overrideQuotaForOrigin`), `--only quick|migration|library|wall`, `--out`, `--dist`, `--chrome`,
  `--playwright-launch` (let Playwright start the browser), `--timeout-minutes`. `--browser firefox|webkit` is passed to Playwright and
  only works where those browsers are installed (here they are not).
- *Where the run differs from the text.* (1) **The wall depends on how Chromium is started, and which way a person's profile goes is not known.** In
  these runs a plain `chrome --headless=new --user-data-dir` (what the script starts) refused a value of 128 MiB and saved 120 MiB, and a Chromium
  started by Playwright (a persistent context, or `executablePath`) saved 160 MiB; a Playwright launch with an in-memory profile refused 127 MiB (once, by
  hand). The reason is not known and the page does not say which is "real Chrome": it prints what it saw, and the error text of a refused put
  (`... too large (size=134217776 bytes, max=133169152 bytes)`) names the limit the browser itself reports, 127 MiB, and is the thing to believe where a put
  fails. (2) A forced low quota (`--quota`) is accepted by CDP and has **no effect** in this headless Chrome 158 (`estimate()` and writes are unchanged, from the
  page's session; the browser session answers "Internal error"); the script prints a WARNING line when the quota did not show. A low quota has to be
  simulated in headed devtools ("Simulate custom storage quota"), which is Release A's rehearsal; the room rule above was tested in node with small quotas
  instead.
- *Round 2 (final review, no MAJOR left; five changes).*
  (1) **The shadow is verified and all-or-nothing.** After `shadowGlobals` has set the three properties it reads them back through `window`, `globalThis` and `self`
  (`indexedDB`), `window` (`localStorage`) and `navigator` (`locks`); the page hands over those aliases as `scope.aliases`. If any of them is not the stand-in (a
  property that cannot be replaced, a setter that ignores it, a proxy), or a later `defineProperty` throws, the ones already set are put back and the check
  **refuses to run** ("NOT RUN: ... still answer(s) with the page's own ..., so the library check was not run"), before anything is opened. Each restore step is in
  its own try/catch so one that cannot be undone does not stop the others. **Delete all** (the emptied restore) is called only after a fresh look at the scratch
  library (`peekLibraryMeta`, not trusting the listing) says it is authoritative and `facade.state().mode` is `v4`; otherwise that step says "not run" and why.
  (2) **The look at the real databases opens an unlisted `memoir.library` only when `memoir.client` holds the sentinel**, which is what the facade's `lookLibrary`
  does (its `isSentinel` and `peekOldRecord`, now exported and used by `real-look.ts`). So the page reads one thing it did not before: the old record in
  `memoir.client`, only when that database is listed and the library is not, to ask whether it is the small marker the migration leaves; it keeps nothing, and the
  intro text of the page says so. Otherwise an unlisted library is not opened at all (an aborted open still creates nothing, but there is no reason to try).
  **A stuck state recorded, not fixed:** an engine that keeps an empty version-1 `memoir.library` after an aborted open leaves `peekLibraryMeta` saying "absent" while
  `createLibraryStore.connect` opens it at v1 (no upgrade runs) and fails on the `meta` store. `connect` is not changed: reopening at a higher version would put the
  database above `LIBRARY_DB_VERSION`, and every later open at that constant would then fail with a VersionError; that cannot be tested well against the fake, so it is a
  Release B item (the risks table in section 6, and a comment above `connect` in `library-store.ts`).
  (3) **A known quota with no usage is "room unknown"** (`known: false`, "storage.estimate() gave no usage"), so the person is asked; before it counted usage as 0.
  (4) **Waits between the heavy steps.** After the library measurement, the migration check and each wall probe the page (and the script) read `estimate()` until the
  usage is back near what it was before the step, every 500 ms for at most 30 s, and print the wait ("usage after the migration check: back to X at once", or
  "still N MB above the M MB it was before, after 30000 ms"). The waiting is `waitForUsageBackTo` in `plan.ts` (sleep injectable; the Stop button is honored).
  (5) **A caveat on the cleanup of leftovers.** Where an engine has `indexedDB.databases()` but no Web Locks (Safari 14 to 15.3), the app's cleanup cannot see that a
  storage-check page is open, so it can delete the scratch databases of a check that is running. And where Web Locks exist, the `ifAvailable` test is not atomic with the
  delete: a page opened in between can lose its scratch databases the same way. Both cost only scratch data (the guard still refuses the real two); the check
  then reports errors and is run again.
- *Main bundle (round 1, minor 5).* The main chunk grew from 507.26 kB to 509.60 kB (+2.34 kB; gzip 159.82 to 160.69, +0.87 kB). About 0.7 kB of that is
  code that the app does not call but that the page imports from modules the main chunk already holds, so the bundler keeps those exports instead of dropping them:
  `checkRoomForSave` and `SAVE_COST_FACTOR` and the four `SPACE_*` thresholds (`storage-health.ts`; `judgeSpace` uses the thresholds anyway), `createArchiveStore` and
  `toStorableMemoirs` (`storage.ts`), `LEASE_MS` (`library-lease.ts`). They cannot be moved out without moving the modules, so they stay and are listed here. About 1.6 kB is
  the cleanup of leftovers (`leftovers.ts`, `scratch-names.ts` and the guard in it), which has to be in the main chunk. No measurement code is in it (the build output was
  searched for `measureLibrary`, `runValueSizeProbe` and `chooseWithinRoom`: none), and at launch the only work is registering one timer.
  **After round 2:** the main chunk is 509.62 kB (gzip 160.71, +0.02 kB on round 1: the exported `peekOldRecord` is the only thing in it), the lazy chunk of the page 54.94 kB (gzip 19.48).

**Results (Chrome headless)** (Chrome 158.0.8127.88 on Linux, 4 cores, 16 GB, a fresh profile, plain `chrome --headless=new` over CDP, after round 2;
the outputs are `r1-120-heavy.txt` and `r1-migr-25|50|100|120.txt` of the runs, not kept in the repo). Desktop numbers: a phone is 3 to 10 times
slower and has less memory.

| Item | Result |
|---|---|
| `navigator.locks` | present and all six behaviours work (exclusive, `ifAvailable` refused while held, shared refused while exclusive, granted after release, queue in order, abort by signal) |
| `estimate()` | 0.3 to 0.6 ms a call (median 0.3 ms); quota 10240 MB, usage 0.0 MB on a fresh profile; `usageDetails` empty; `persisted()` false (1.7 ms) |
| `estimate()` after a large write | a 32 MB random value showed as +32.1 MB (100%) at 0, 250, 1000 and 3000 ms, and +0.0 MB at once after deleting it |
| `estimate()` after deleting a large library | **once it did not follow**: after a migration check had written and deleted about 250 MB, `estimate()` still read 180 MB in use, 17 s later (until the next check created a database); a run of the same check alone read 0 at once. Not explained. **Round 2 (waits, 120 memoirs, heavy):** after the library measurement usage was back at 0.0 MB at once; after the migration check it was still 94.3 MB above the 0.0 MB it was before, after the whole 30 s; the two wall probes then took that stale 94.3 MB as their baseline ("back at once"); the library measurement of that run read "on disk" 123.3 MB (86 MB it wrote, 37 MB more: the figure of the deleted old database still counted); at the end of the run, and 5 s later, usage read 0 MB (the script's new header line). So Chrome kept counting deleted data for well over 30 s and then let go; the cause is still not known (a collection through CDP, a `deleteDatabase` of a missing name and `databases()` did not clear it; a guess that the backup file's Blob is held was not confirmed and is not claimed). |
| `checkRoomForSave` against the live numbers | 1 MiB fits, just under free/1.3 fits, exactly free is refused; 0.6 to 3.2 ms |
| 5c thresholds on this quota | 70% and 90% decide; the two absolute lines (200 and 50 MiB free) decide only below a quota of 666.7 MB and 500 MB |
| `indexedDB.databases()` | on a fresh profile empty, so nothing was opened (see the look above); a scratch database is listed at v1 when created, still at v1 closed, at v2 after an upgrade, not listed after delete |
| Migration of a scratch old record, 25 / 50 / 100 / 120 memoirs (old record about 25 to 122 MB) | Web Lock path 522 / 1106 / 2085 / 2386 ms, lock held 463 / 1053 / 2032 / 2332 ms; a save asked for in the same tab waited 263 / 861 / 1663 / 2183 ms (4a's design: the lock is held for the whole run); longest gap between two fenced transactions 232 / 383 / 469 / 489 ms; longest stall of the main thread 69 / 95 / 219 / 277 ms; reading the old record is 285 to 656 ms of it |
| Same on the lease (no Web Lock) | longest gap 215 / 401 / 418 / 439 ms; that is 0.4% of the 120 s lease at 120 memoirs |
| Migration memory (JS heap, sampled every 50 ms) | before 5.6 to 6.4 MB; highest +57 / +119 / +183 / +258 MB over it (one run: at 120 memoirs the heap reaches 264 MB) |
| `facade.backup()` | file 19.3 / 38.6 / 77.1 / 92.5 MB in 379 / 711 / 1932 / 1929 ms |
| `facade.restore()` into the library that has it | 1249 / 2332 / 4488 / 5683 ms, every memoir "unchanged" (nothing written: the cost of reading the file) |
| `facade.restore()` into a library emptied by Delete all | 1373 / 2656 / 5294 / 6814 ms, every memoir added (about 20% more time than the no-op restore) |
| Memory (JS heap, after a collection, sampled every 50 ms: peaks are at least this high) | baseline 7.6 to 9.4 MB (does not contain the library's photo strings); backup peak +43 / +63 / +104 / +102 MB; restore peak into the library that has it +78 / +144 / +273 / +310 MB, into the emptied one +82 / +147 / +274 / +319 MB |
| The page's renderer process (resident, 200 ms samples; the script's header) | about 150 MB before, highest 438 / 675 / 1019 / 1486 MB for the four sizes (migration check alone; that includes the 25 to 122 MB the page builds and holds as the old record); 1393 to 1639 MB in a full run with the 160 MiB step |
| All the browser's processes together | 1.0 GB before, highest 1319 / 1725 / 2197 / 2490 MB (migration check alone), 2.6 to 2.7 GB in a full run |
| Value-size wall | 120 MiB saved, 128 MiB failed with `UnknownError: The serialized keys and/or value are too large (size=134217776 bytes, max=133169152 bytes)`; string and typed array alike; 160 MiB is not reached; none under a Playwright launch (see above) |
| Forced quota (CDP) | no effect in headless 158 (see above) |
| Time of the whole run, 120 memoirs, heavy | 45 s before the waits; 84 s with them (the 30 s wait after the migration check, and the two wall probes) |
| Launch with 30 MB of scratch leftovers | removed 8 to 11 s after launch by the app; no request for the page's chunk; no long task near it |

- *What the numbers say.* (1) **Lease renewal:** no stretch without a fenced transaction came near a lease, even at 120 memoirs (the longest
  gap is 0.5 s against 120 s). A phone 10 times slower is still 5 s; the open question of 4a ("does any plan or hash take longer than a lease") is
  **answered for Chrome desktop** and stays open for a phone. (2) **Migration lock hold:** about 2.3 s at 120 memoirs (a 122 MB old record, which
  is the size of the wall), so a save in the same tab waits as long as the run does; a phone could make that tens of seconds. The per-batch lock
  that would fix it is 4a's to change and is still B's decision. A library bigger than the wall cannot exist in the old layout in a
  wall-enforcing profile, so 120 memoirs is the largest old record this page needs to try. (3) **Memory:** the migration reads the whole old record
  (+258 MB of JS heap at 120 memoirs, 122 MB of it the record). The backup file is built whole (+102 MB of heap, 92.5 MB of file). **A restore reads the whole
  file and parses it before it merges anything, so its peak does not depend on whether anything is written:** +310 MB into a library that already has every
  memoir and +319 MB into an emptied one, and the emptied one takes about 20% longer. The first build measured only the no-op restore, which is the same
  read; the figure holds, but it was not "a restore" until the emptied one was measured too. The heap figures leave out the photo strings and the
  blobs, and the sampler misses peaks inside a synchronous stretch, so the renderer's resident memory (1.5 GB at 120 memoirs, of which the page's own copy of the
  library is a part) is the figure to compare with a phone's limit. Both fit a desktop and are what to look at on a phone (jetsam), see "needs a device".
  (4) **`estimate()`** was fast, exact and immediate after a write in Chrome, so nothing here rules out the refusal before a write for the library layout; but
  Chrome is the engine where it was always trusted (2.1 and 3.12 say Safari and the WebViews are the doubtful ones), and **it did not follow once after a large delete**
  (above), which would make a refusal that is built on usage too strict for a while after a Delete all or a restore; that is one more reason to keep the decision
  deferred. (5) **Thresholds:** nothing here changes the 5c thresholds (70% and 90%, 200 and 50 MiB free): on a 10 GB quota the percentages decide, and the
  absolute lines are for small quotas that this run could not simulate. **The decision of 3.12 stays as built in 5c** (no refusal before a save).
- *For 5d, item by item* (the list of the 5a to 5c "For 5d" bullets, the risks table and rehearsal step 4):
  - `estimate()` usage, quota, timing and `persisted()` per engine (5c): **done in Chrome only**; Firefox, Safari, Electron and both WebViews need a device.
  - Is `estimate()` right straight after a large write, so the refusal before a write can be turned on (5c, 3.12): **done in Chrome only** (yes, after a write; not
    reliably after a large delete); the other engines need a device, and the answer there is what turns the refusal on or leaves it off.
  - `checkRoomForSave` against a real browser (5c): **done in Chrome only**; the page prints it on every engine it runs on.
  - `indexedDB.databases()` beside a plain open and the listing's completeness (4b, rehearsal step 4): **done here** for the mechanism (the page prints both and a verdict,
    and tests detect an incomplete listing); on a real, migrated library on each engine it **needs a device** (Chrome's fresh profile has no real database to compare, so
    nothing was opened there), and on an engine where an aborted open leaves a database behind the page now avoids `memoir.client` altogether.
  - The facade's look at the library flag (`peekLibraryMeta`): **done here**, printed beside the listing where the library exists. The page does not read `getLibraryFacade().state()` (see above).
  - Backup memory peak through `facade.backup()` (5b): **done in Chrome only** (JS heap with its limits, and the renderer's resident memory); a phone's kill threshold **needs a device**.
  - Restore memory (5b): **done in Chrome only**, into a library that has the file and into an emptied one; same.
  - Migration lock hold on a large library and the wait of a save (4a, 5a): **done in Chrome only**; a phone **needs a device**.
  - Lease renewal gaps, whether any plan or hash outlasts a lease (5a): **done in Chrome only** (0.5 s of 120 s); a phone **needs a device**.
  - Memory of the migration's read of the whole old record (5a): **done in Chrome only**, sampled this time (JS heap +258 MB at 120 memoirs, peaks at least that high; the renderer's resident
    memory in the table); a phone **needs a device**. (The first build marked this done without sampling the heap during the migration.)
  - Electron packaged build on `file://`: locks, `estimate()`, IndexedDB (risks table): **needs the packaged app** (open the page by `location.hash='#storage-check'; location.reload()` in its devtools).
  - Safari, Firefox: **need those browsers** (not installed here; the script's Playwright path would run them).
  - Android WebView: **needs a device** (it is Chrome's engine, so the same wall is expected; the page is how to check).
  - iOS WKWebView (no 127 MiB wall known, `estimate()` coarse or missing, Web Locks missing before iOS 15.4): **needs a real phone** with an inspectable build.
  - The value-size wall: **done in Chrome only** (127 MiB), with the note that the way the browser is started changed the answer and which one is a person's profile is not known.
  - A forced low quota to see amber and red: **not done here** (CDP override has no effect in headless 158); **Release A's rehearsal** in headed devtools. The room rule's behaviour on
    a small quota is covered by tests in node.
  - Whether `persisted()` is true on an installed app: **needs a device** (it was false here, as expected for a page that never called `persist()`).
- *Mutation checks* (each applied, the tests run, the file restored). First round, twelve: the guard stops refusing a real name; the Web Lock names lose their prefix;
  cleanup ignores the listed names; `plainOpen` does not abort `upgradeneeded`; the migration given the page's `localStorage`; the facade given the page's `localStorage`; a raw
  `indexedDB` handed to the migration check (source contract); the hash route matching by prefix; an incomplete listing not noticed; a flat `estimate()` believed; the look
  deleting an absent database; and the migration check leaving its scratch databases behind, which survived the first run and is caught since an assertion that they are
  deleted afterward was added. All twelve caught. **Round 1, sixteen more, all caught:** the shadow does nothing (3 tests, among them the one that makes the look fail); no put-back
  (3 tests); the mode check removed (the backup then runs on a legacy facade: caught by the same test); the check not wrapped in the shadow (2 tests); the leftovers cleanup skipping the
  guard (4 tests); the cleanup guessing a name where there is no `databases()`; the cleanup ignoring an open storage-check page; the app never scheduling the cleanup (source
  contract); the migration check, and the size probe, ignoring the room rule; no room figure counting as a yes (2 tests); the room factor 1 instead of 3 (6 tests); leaving the page
  deleting nothing; and three on the look: `memoir.client` opened when not listed, an unlisted library opened with no client listed, and `memoir.client` opened where there is no
  listing. (One of the sixteen first survived because the mutation was a no-op I wrote by mistake; rewritten, it is caught.)
  **Round 2, twelve more, all caught:** the shadow not read back (2 tests); the aliases not checked (2); no roll-back when a `defineProperty` throws (1); no roll-back when the
  read-back fails (2); a refusal not reported (1); Delete all without the fresh look (1); the page not giving the aliases (source contract, 1); an unlisted library opened
  whenever the client is listed (1); the sentinel read when the library is listed too (survived until an assertion on the number of opens of `memoir.client` was added; then caught);
  a quota without usage counted as 0 (1); no wait after a check (2); a wait with no cap (the test then never ends: it was stopped by a timeout, so this one is "caught" only
  as a hang).
- *Open questions.* (1) Why `estimate()` stays high for 30 s or more after a large delete, sometimes (above; round 2 saw it after the migration check, 94.3 MB, and not after the library measurement), and why a first diagnostic run read 0 at once: the page prints the usage in the room lines so that a run shows it; the library measurement was moved
  before the migration check in "Run everything" because it reads usage before and after its writes and got a negative "on disk" figure from the stale reading. (2) Whether a person's
  Chrome profile has the 127 MiB wall (above). (3) The script cannot answer the page's yes/no question: where `estimate()` is missing, a script run skips the checks that ask ("NOT RUN").
- *Not done, on purpose.* Streaming the wall probe to find the exact byte limit (the page says "between 120 and 128 MiB"; `measure.mjs --sizes` takes other sizes); a run of the whole facade
  (`getLibraryFacade()`) on scratch (the legacy paths in `storage.ts` read the page's own databases; they are shadowed during the check, but the page still does not start the app's facade);
  `measureUserAgentSpecificMemory`; a persistent history of results; changing any threshold or turning on the refusal before a write.
- *For Release A (6) and B (7).* Run the page on each engine in the rehearsal, with the same `--memoirs 120` shape as above, and keep the output beside the A version id.
  B's review of the device numbers is this list: what is "needs a device" above has to be filled, or accepted as unknown, before B ships.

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
  differs, and in the step 2 form any record with a `sealed` or `sealedUntil` key), the plain-to-envelope
  upgrade of an untouched sealed record, seal and unseal conversions, and the backup round trip of an
  envelope (blob refs inside `sealed.memoir.assets`, manifest version 2, reader refusing version 3).
- Codec: stored body to `Memoir` and back is the identity for every field, including `feeling`,
  `sealedUntil`, `people`, `places`, `ownWords`, audio, unknown fields, empty optional fields;
  `dayKey === memoirDay(body)`.
- Save: one transaction; unchanged assets not rewritten; removed assets deleted with the record; `rev`
  increments; two interleaved saves of different memoirs both survive; the placeholder merge in 4.2 for the
  three cases there; a failed put leaves the previous record and assets exactly as before.
- Remove: tombstone and scrub entry written; stale `updatedAt` refuses; remove then an automatic merge of an
  older backup (`tombstones: 'respect'`, the default) does not resurrect it, and the same backup restored on
  request (`'ignore'`) brings it back, counts it in `restoredDeleted` and clears the tombstone.
- **Migration crash sweep:** run the whole migration with `crashBeforeCommit(k)` and `crashAfterCommit(k)` for
  **every** k from 1 to the total transaction count, restart, finish, and assert after each: old record
  either untouched or a valid sentinel with a copy; `authoritative` implies all counts equal; final state
  equals an uninterrupted run. **Added cases:** (M3) after retire, wipe `memoir.library` and rerun: the
  source is `pre-v4` plus inbox keys, never the sentinel, the library comes back and the `library-rebuilt`
  notice appears; (M2) crash between the
  retire transaction and the end of the `pre-v4` import, then restart with the sentinel present: the import
  still runs and a later C check passes only after it did.
- **Inbox:** (M1) two old-build writes before any import: both inbox keys exist, neither is overwritten,
  both import; an unreadable record in a snapshot goes to `salvage` and does not block the rest; (M5) a
  deletion by an old build produces the `old-removed` notice and no deletion; a stale step-1 tab after a
  new-layout Delete all produces `old-held`, not a resurrected library; (M7) a library with duplicate ids,
  then a snapshot that edits one of them: matched on id plus `updatedAt` first, then on the fingerprint,
  else added as new, nothing replaced.
- **Deletion detection (N1), both rehearsal cases as tests.** (a) After retire, step 2 plus P1a saves one
  memoir: its snapshot contains the notice id, so the base is empty and there are **no** `old-removed`
  candidates (30 source memoirs, none proposed). (b) A stale step-1 tab that still holds the 30-memoir list
  deletes memoir D and saves, after the library has gained a new memoir: the snapshot lacks the notice id,
  shares ids with the source, and the candidates are **exactly {D}**; the new memoir is not proposed;
  "Remove" tombstones D and nothing else. Also: a snapshot sharing no id with the source yields none; the
  base is never replaced by a snapshot; tombstoned and scrubbed ids are never candidates.
- **Stamp rule (N2):** a record edited by a P1a build carries `_w` and a missing field listed in `_w.fields`
  is deleted; a stamp-less record missing a field the previous old-side version had is kept unless the
  field is in the step 1 set; an untouched record keeps its old `_w`; the notice memoir edited by an old
  build is imported as a new memoir; nested unknown keys survive an import (P1a recursion with `E` as `R`).
- **LocalStorage keys (m1):** collected keys are removed after the inbox put commits; a crash between
  collects twice and imports once; an already applied `fallbackRevision` is skipped; a failed reconcile
  (3.5 step 1) leaves the keys for 3.6 step 4.
- **Delete all (3.11):** every crash point (including between steps 2 and 4, with the localStorage keys
  already gone); the v2 marker and the in-database intent; no localStorage; both databases and every key
  family; an old build's v1 Delete all raises `old-delete-all` and is never replayed into the new library; a
  clean new-layout Delete all and a fresh install raise nothing; `memoir.client` created by an upgrade
  raises nothing; a new Delete all clears held snapshots; (N3) Delete all in A, and in B before migration or
  while blocked, clears `memoir.client` with **no** sentinel, clears a partial copy, and leaves the library
  non-authoritative. Keep the existing clear-related tests for the old key.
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

**As built (4d)** (`library-fuzz-gen.ts`, `library-fuzz.ts`, `library-fuzz-cli.ts`, `library-fuzz.test.ts`, `scripts/fuzz.mjs`). The
fuzz runs the real code on the in-house fake browser: the current `storage.ts` (P1a) and the vendored step 2 and step 1 builds
as the old side, and the migration, the imports, Delete all, the lease and the library as the new side.

- *Running it.* `npm test` runs 50 seeds in each lock mode (about 15 s; Web Locks present, and `navigator.locks` missing, which
  puts the lease in charge). `MEMOIR_FUZZ_SEEDS=N` and `MEMOIR_FUZZ_START=S` change that. A long run is
  `npm run fuzz -- --seeds 5000 --start 1`, with `--lock locks|lease`, `--actions N` (a fixed length), `--stop N` (stop after N
  failing seeds, default 5), `--no-shrink`, `--no-stories` and `--verbose`. It prints a line per hundred seeds, then the totals and
  what the run covered (import totals, migration origins, answers, crashes by action). A failing seed prints the seed, the lock
  mode, the invariant that broke, a command that replays it (`npm run fuzz -- --seeds 1 --start <seed> --lock <mode>`, with
  `--no-stories` and `--actions N` when the run had them) and the **minimal action trace**: the scenario is shrunk by dropping actions, trailing ones first, one at a time, keeping every drop that
  still fails with the same invariant, and each line of the trace shows the action, what it returned and the state after it.
- *A seed replays exactly.* The world owns the clock: a fake global `Date` (`Date.now()` and `new Date()`, which the old builds stamp
  archives with), `setTimeout` and `crypto.randomUUID` are driven by the run's own clock, and a timeout fires only when a step moves
  that clock. A page that crashed is not drained for a number of event-loop turns: whatever it still has queued keeps the browser epoch
  it started in and cannot reach the browser that comes back. A test (`library-fuzz.test.ts`) runs five seeds, one with crashes, twice
  in both lock modes and compares the whole trace and the counts. Before this, a real `new Date()` in the old builds and real
  timeouts made a few seeds in a hundred end differently between runs. Because a fake timer fires only when a step moves the clock, an
  action that waits for time to pass (a future `await sleep(n)` in the code under test) would never finish: an action that is still
  running after 20 s of real time fails as `action-stuck`, naming the fake timers pending and what to do, instead of sitting until the
  test timeout.
- *The generator* is a pure function of the seed (mulberry32; a test pins that). A scenario is data: a starting state and a
  list of actions that name their target by a fraction in 0..1, so dropping an action never invalidates the next. The starting
  state is one of three phases: an old layout with no library (62%), a library the clean migration has just built (28%) or a
  library that holds a sentinel (10%). Old records come in the shapes of 5.3: v3, v2, bare arrays, text, numbers and missing; 0 to 60
  memoirs with every optional field on or off; unknown fields at the top level and inside photos, sections and diagnostics; a `_w`
  stamp or none; sealed memoirs (a seal ahead, a day that has passed, a plain `sealedUntil`) and envelopes, each with a secret
  token in its text; audio; unreadable junk of fourteen kinds (no id, wrong types, `null`, huge strings, a bad asset); duplicate ids with the same and with
  different content; a localStorage v2 (marked or not, newer or older) and v1, a corrupt spare copy in both stores, `pre-v4` and inbox
  keys. The actions: an old build (P1a, step 2 or step 1) loads, saves (an edit, an add, a delete, a touch, a sealed add; as an
  update or as a stale tab that saves the list it read earlier; through IndexedDB, through localStorage, or with IndexedDB
  failing) or runs its Delete all; the new build's `migrate`, `imports.run`, `scrub`, `clear.open`, `deleteAll`, `save`, `add`, `remove`
  and the four answers; quota pressure; the clock; a relaunch (a new page over the same storage). Any write can be cut at a
  random commit (before, after, or after a localStorage write) or made to fail. About 60% of the seeds also get one of four scripted
  sequences (a stale tab saving an edit after the migration, a stale tab saving after Delete all, an old build deleting a memoir
  the library holds, an unreadable record in a snapshot), drawn from a second random stream so that `--no-stories` gives the
  plain generator's scenarios: random order alone reached the replace and held paths in under 1% of the seeds. After the last
  action the run is **settled** as the next launches would settle it (quota lifted, a cut Delete all replayed, the migration
  retried until it commits, the imports run three times, each notice answered by a plan the scenario carries, a scrub, the
  imports again), and every one of those steps is checked like any other.
- *What is checked* (after every action, then at the end):
  - **No memoir lost.** Every readable memoir held anywhere (the library, the old live record, a localStorage fallback,
    `pre-v4`, an inbox key, a held snapshot) is still held after each action of the new build, in the same or a newer version or
    under a copy the imports made of that id (a renamed duplicate, a notice copy, or the memoir an id was matched to by its content),
    unless the person removed it (a tombstone, Delete all, Remove on a held snapshot). The same content under any other id does not
    cover it: losing one of two identical twins is seen. While the old layout is the library, what the person has is what the **old loader shows**
    (P1a's `readArchiveWithReport`, which prefers a newer fallback), not every container.
  - **Every unreadable value is in salvage or in the old key** that held it, byte for byte, and the salvage index equals the salvage
    store (no title outlives its record, no record lacks an entry).
  - **No resurrection.** What a tombstone, Delete all or an answer removed is never back in the library, by id or by content,
    unless the person answered Add.
  - **Nothing from nowhere.** Every field of a memoir in the library is, byte for byte, the field of some version an old build wrote or
    the person saved. Only a record that the imports' *replace* wrote (a stale tab's newer version merged with the library's) may be a
    mix: there every list entry (matched by id) and every key of an object must come from some version, and an empty list or object
    needs a version that had one.
  - **No field stripped.** Every key and value of the record an old build wrote is in the library's body (the library may hold more:
    it keeps what a stripping build dropped), and a key that goes away between two library versions did so by the writer's
    `_w` stamp or the step 1 field set, never in a save of the library. The comparison is exact on every path (the migration, the
    imports' add, held snapshots, answers); only for a record the imports' replace wrote does it accept the three repairs of that path
    (strings trimmed, an orphan `assetId` repaired, nested keys that only one of the two versions had). The evidence that a record
    is one of those comes from the product, not from the shape of the run: `createLibraryImports` has a test-only `onReplace(id,
    updatedAt)` that its write calls for every replace, and the harness marks a library record only when it holds one of the versions
    replaced in that step and the step changed it (a replace whose commit was cut leaves the older record and marks nothing). An
    add, a migration, a held snapshot, a scrub, an answer or a relaunch never earns the lenient comparison.
  - **Sealed is never exposed.** No secret token of a sealed memoir is in `list()`, the salvage index, the notices or the salvage
    listing, and `loadAsset` of a sealed memoir is null. A token that an unsealed version of the memoir also carried (a stripping
    old build opens a seal) is not secret any more.
  - **The library is whole.** No record that cannot be read back, no orphan asset, `stats.memoirs` equal to the records.
  - **Errors.** An action may end with the errors of the list in the harness (storage refusing, a Delete all waiting, a lease lost,
    a timeout); a plain `Error` only with the message "Archive storage unavailable" (an old build with no storage at all). Anything
    else fails the run.
  - **Old builds never write the library** (`memoir.library` is byte for byte as it was after every old-build action), and once the sentinel is in
    all three old builds read exactly the notice memoir.
  - **The oracle of 5.3.** After a migration from a live source, the readable memoirs of the old loader and the library are the same
    set by id, raw against raw, apart from the recorded renames, and the migration's own counts (copied, renamed, statistics)
    match.
  - **Delete all leaves nothing**: the stores are empty, the statistics are reset, no import state, held snapshot or inbox key remains
    (a write that lands while a Delete all is pending is swept by its replay: writes wait for the replay, an old build cannot).
  - **Convergence and rest.** Settling ends authoritative with no Delete all pending, after the scrub no old copy of a removed
    memoir is left outside a held snapshot, the lease is released, a further run of `open`, `migrate`, `imports` and `scrub` changes
    nothing, and the content check of Release C finds `pre-v4` covered.
- *Seeds run.* With the fixes in and the harness reproducible and exact (review rounds 1 and 2 of 4d): the plain generator (`--no-stories`) over seeds 1 to 7500 in both lock modes (15,000 runs, 364,484 actions, 6,734 crashes at random commits, 453,087 commits, 447 migrations stopped by the quota, about 17 min) and the default generator over seeds 1 to 5300 (10,600 runs, 295,758 actions, 6,697 crashes, 393,779 commits, 344 migrations stopped, about 13 min) all pass. A run covers the replace path of the imports (113 `updated` per 15,000 plain runs and 630 per 10,600 default runs), held snapshots, notice copies, renamed duplicates, salvage, the scrub of `pre-v4` and of held snapshots, every answer, and a crash in every kind of action; the totals are printed at the end of each run. All of these runs are on the final harness. Plain seeds 3989 and 5480 are the ones that exercise the replace path's repairs (an orphan photo id repaired inside a merged section, a trimmed `ownWords`; both listed below). Seeds from the first passes of this phase (before the clock was the run's own) are not all quoted below: the generator is unchanged, so the scenarios are the same, but a few seeds that ended differently from run to run could not be tied to a case again.
- *Bugs found, and fixed (three, each with a regression test in `library-imports.test.ts` and its own commit):*
  1. **Seed 1235, `no-field-stripped`.** When a stale tab's newer version X replaced the library's record R, a top-level key neither
     build knows that both had took R's older value, because the P1a pass-through had already put R's value in the body and
     `carryUnknown` skipped keys that were there. X is the newer version, so its value now wins.
  2. **Seed 1599, `unreadable-kept`.** A held snapshot keeps its unreadable records where they are (they are salvaged only when it
     is imported). When the scrub took the last readable memoir out of one, it deleted the key and the unreadable records went with it,
     in no salvage and no old key. The scrub now salvages them (the keys an import would use) first.
  3. **Seed 105, `unreadable-kept`** (found once the harness stopped excusing it, review round 1). The same loss through the other
     door: answering Remove to a held snapshot deleted the key whole, and its unreadable records with it. The answer now salvages
     them first, with the same call. The memoirs the person removed are still removed, and a broken copy of one of them (an unreadable
     record that describes the same id) goes with it, as in the scrub: its title would otherwise sit in the salvage index for a
     memoir the person said Remove to.
- *Product decisions and findings not fixed* (none needs a change before 5a; the seeds quoted here are those of the plain
  generator, `--no-stories`, and were re-checked on the final harness):
  - **The scrub takes a removed id out of every old copy, whatever the version: a product decision, not an open question.** A held
    snapshot's copy of a removed id that is *newer* than the tombstone (an edit the person never saw, waiting for an answer) goes
    with it. This is the "Privacy of deleted memoirs" rule of 3.6 as written (`imports.scrub` holds ids, and `pre-v4`, held snapshots and
    salvage are scrubbed by id, not by version); the alternative (compare versions, keep a later edit) would leave a removed memoir's
    text in `memoir.client`. The fuzz expects the scrub's behaviour, and only for facts in `pre-v4` and the held snapshots (the label
    of the `pre-v4` facts was compared wrongly until 5b's review, which made that branch dead; fixed, and `covered()` now lets a newer
    version of any renamed copy hold an older one, not only the notice memoir's).
  - **The scrub also deletes the duplicate-id salvage copy of a surviving renamed memoir when the keeper's id is removed: on purpose.**
    When a live record holds two versions of one id the migration keeps one under the id and the other under a fresh id, and keeps the
    renamed one's original in salvage as a `duplicate-id` record. Removing the keeper's id puts the id in `imports.scrub`, and the scrub
    takes every salvage record of that id (`library-imports.ts`, the salvage step: records matched by id, and by the store when the
    index lists fewer than it holds). The renamed memoir is a different memoir, still in the library with every field, so nothing is
    lost, and the salvage copy under the removed id would keep the removed memoir's id and text (3.6 "Privacy of deleted memoirs") for a
    memoir that is only there under another id. Seed 27 of the 5b run is this case; the oracle now counts the successor as custody.
  - **A newer version's own nested unknown keys are lost in the imports' replace, and only there** (seeds 311, 751, 1134, 1235, 1336):
    the recursion keeps the *stored* record's unknown keys inside photos, sections and the music track, and X's top-level ones, but not
    a key nested inside X's own photo, section or `diagnostics` that R lacks (the pass-through itself replaces `diagnostics` whole and
    does not merge lists with repeated ids). Only a version that a P1a build wrote after a later build added such a key can have one.
    This is open question 2 and it is **replace-only**: the migration, the imports' add, held snapshots and the answers keep every
    nested key (the fuzz compares those exactly, and with the add path made to strip them it fails on seed 56, with and without
    stories). Only a record the harness knows the replace wrote is compared on the keys both versions have.
  - **Two repairs are accepted on the replace path, and only there**: orphan `assetId`s are repaired by position and strings
    (`ownWords` included) are trimmed when the replace stores the parsed form (seeds 3989 and 5480). Every other path is compared
    exactly, `ownWords` too.
  - Behaviour of shipped code that the fuzz found and accepts: the old reconcile drops `memoir.archive.v1` when a readable v2
    exists; a localStorage copy whose revision the live record already carries is dropped by the imports as `applied`, also when a
    later old-build delete has taken the memoir out of the record; a stale tab's write that lands during a pending Delete all is swept
    by the replay; the attempts counter of the migration (`memoir.migration.attempts.v1`) that a crash after the commit leaves is
    removed by the next launch's `migrate`, so convergence takes one more launch. (The seed numbers these had in the first passes are not
    quoted: they came from the harness before the clock was the run's own.)
  - The harness had about twenty false alarms in its first runs (the old-layout view of a custody that the old loader decides, a
    page that outlives a crash, held keys named differently for `pre-v4`, and so on) and four more once seeds became reproducible,
    all of one kind: code of a page that died reaching the browser that came back (a timer that fires in a later step, a
    `localStorage` write after the restart, the harness's own read putting a plain `window` in place). Each is a line of the harness now,
    and none hides an invariant. The checks were then made exact where review round 1 found them too wide: the lenient comparison
    only for a record the imports' replace wrote, a mix of versions checked entry by entry, a copy found by content only under the ids
    the imports renamed or matched, the scrub's exemption only for `pre-v4` and held facts of an id removed one at a time (Delete
    all has its own rule), a plain `Error` only with the message "Archive storage unavailable". Mutation checks on the final
    harness, each a one-line change of the imports, first fail at (plain generator / default generator, locks): a newer version never
    replaces the library's record, seeds 214 / 3; the scrub's salvage switched off, 1599 / 101; the Remove answer's salvage switched
    off, 105 / 105; `carryUnknown` keeping the older value, 1235 / 1235; the add path stripping nested keys, 56 / 56. That last one
    over seeds 1 to 600 (both lock modes): 8 default and 7 plain seeds fail (56, 104, 214, 351, 394, 501, 535, 540 and 56, 104, 186, 351,
    501, 535, 540); every other seed in which the mutation stripped a key also fails except 311 (both generators) and 214 (plain only), and
    each is right to pass: in 311 the stripped version of `v1` is later replaced by a newer one (`onReplace` fired), so the record is a
    replace result and the replace's known limit applies; in the plain 214 the stripped copy of `v1` came from `memoir.archive.v1`, which
    the old reconcile ignores when a readable v2 exists, and the library holds the v2 copy of the same id and time, which has no nested
    keys to lose.

**Fuzz sweep after 5d** (a long run on the final build, with the facade, backup and quota phases in; `library-fuzz.ts`,
`library-imports.ts`, `library-clear.ts`, `library-facade.ts`; each fix has a regression test and the seeds are pinned in
`library-fuzz.test.ts`). Seed 24092 (the finding) and a sweep over the ranges below found three distinct failures. Two are
product, one is the oracle:

- **Seed 24092, `unexpected-error`: Keep refused with a plain `Error` (product, typing).** An older build's Delete all raised
  `old-delete-all`; a new Delete all then stopped after its first commit (the intent is in, nothing else); the answer Keep
  rejected with `Error('A Delete all has not finished yet; finish it with open() first.')`. The refusal is right (that Delete
  all removes everything, the notice included, so "your memoirs are still here" would be false), but it was untyped, so the
  facade and `describeStorageRefusal` could not word it. *Decision.* `keepAfterOldDeleteAll` throws `LibraryClearPendingError`
  and touches nothing. **Remove all does not refuse**: it is `deleteAll()`, which resumes the pending Delete all and finishes it,
  which is the answer the person gave; a test pins both. The facade (`library-facade.ts`) now reports a refused Keep like any
  other write that meets a pending clear (`noteRefusal` sets `state.clear = unfinished`, so the person gets the "Delete all not
  finished" screen with Try again), and the answers to `old-removed` and `old-held`, which the imports return as `skipped:
  'clear-pending'` and the facade used to ignore (the button did nothing and said nothing), now throw the same error. The toast
  for an answer says "Delete all hasn't finished, so that can't be answered yet. Try again once it has." (`describeNoticeRefusal`,
  used by `answerStorageNotice` in `App.tsx`); the save line ("nothing can be saved yet") was not true of an answer. The fuzz
  already expected `LibraryClearPendingError`; plain `Error` acceptance is unchanged (still only "Archive storage unavailable").
  Tests: `library-clear.test.ts` (Keep refused, nothing written, Remove all finishes the Delete all), `library-facade.test.ts` (all
  three answers, the gate state, Try again), `library-facade-copy.test.ts` and `copy-review.test.ts` (the wording), and the seed in
  `library-fuzz.test.ts`. The other plain `throw new Error(` of the library modules were checked and left: `The old Delete all
  marker could not be removed.` (Keep; `localStorage` refused: the generic "Couldn't do that. Try again." is true), the
  backup and restore messages (already written for the person and shown as they are by `backup-flow.ts`), `The library kept
  changing under an import.` (a background run: nothing is shown), the argument checks of `library-backup.ts`, and `Archive
  storage unavailable` (an old build with no storage; the fuzz expects it).
- **Seed 30632 with `--restore`, `scrub`: a removed memoir lands in `pre-v4` (product bug, a privacy gap).** The migration
  committed and stopped before its retire (the commit is durable, the retire is owed); the person then removed `m6`, and a scrub ran.
  `pre-v4` did not exist yet, so the scrub had nothing to rewrite and **took `m6` off its lists**; the next run's retire then copied
  the old live record, which still held `m6`, into `pre-v4`, and nothing ever scrubbed it again. `scrubLocked` now leaves the ids on
  `imports.scrub` and `meta['scrub']` while the first retire is still owed (the live record is an older build's write, `pre-v4` is
  absent and `imports.preV4` is `'none'`); the scrub that follows the retire takes them out of the copy. Salvage and held snapshots
  are scrubbed on the first pass as before. Test: `library-imports.test.ts`. The product path to it is narrow (the facade runs the
  imports before its idle scrub, so it needs a retire that did not finish and a delete in the same page), which is why 7500 plain seeds
  never reached it.
- **Seeds 21830 and 22558, `no-field-stripped` (harness gap, no product change).** On a record the imports' *replace* wrote, an
  unknown key nested in a photo or a section that both the stored record and the newer version have keeps the **stored** record's
  value, not the newer version's. That is the pass-through's rule (`mergeObject`: "Keys this build does not know are kept from the raw
  object"; the edited memoir is a parse, so it cannot carry an unknown value) and the line this document already gives for the
  replace ("the recursion keeps the *stored* record's unknown keys inside photos, sections and the music track"); the oracle only
  excused a nested key that one of the two versions lacked, not one with two values. `normalised` now also leaves out, for a record
  the imports replaced and inside `assets`, `sections` and `musicTrack` only, a nested key that is not one of the pass-through's known
  fields (`assetFields`, `sectionFields`, `musicTrackFields`) when both versions have it. Nothing else is relaxed: top-level
  keys, known nested fields and every other path stay exact, and `nothing-from-nowhere` still demands that the library's value is one
  some version had. The `carryUnknown` mutation of 4d (keeping the older top-level value) still fails seed 1235 on the new oracle.
- **Review round 1 of this sweep (fixes on top of the above).**
  - *Held and inbox snapshots* (privacy, product). The retire-owed guard closed only the case where `pre-v4` did not exist yet. A
    stale tab that wrote a list again after a memoir was removed and its id released (the retire goes to an inbox key, the removed
    memoir is skipped by its tombstone, the others are held) kept the removed memoir's text in the held key, because the scrub
    had no ids. `importSnapshot` now adds, for a snapshot it keeps (held, or `pre-v4`), every id with a tombstone to `imports.scrub`
    (3.6 line "Held snapshots are scrubbed for the tombstoned ids they contain"). The guard is still needed: a verified `pre-v4` is not imported at
    all, so the general rule never sees it. Test: the reviewer's scenario in `library-imports.test.ts`, which fails without the rule. The fuzz's
    final check now fails a held copy that holds a tombstoned id which is not on the scrub list; a 3,000-seed run with the rule switched
    off did not reach that state (the scenario needs a Delete all, a stale tab twice and a remove in order), so the unit test is the proof.
  - *Answers to a notice* (`library-facade.ts`, `library-facade-copy.ts`). Every `skipped` reason of an answer other than `no-notice` is
    now thrown (`ImportsAnswerSkippedError`), never swallowed: `clear-pending` shows the gate as before, `newer-format` and
    `unreadable-meta` set the read-only state, and each reason has its own line (`describeNoticeRefusal`); `superseded`, `sentinel-changed`
    and `cleared-meanwhile` map to the caller's generic "Couldn't do that. Try again." In `App.tsx` the toast is dropped when the gate
    shows (a refused Keep put up both).
  - *`cleared-meanwhile`* (`library-imports.ts`). `clear-pending` was also raised when a Delete all had **finished** (a fresh sentinel in
    the old record, `clearedAt` moved since an answer began, the marker gone) and the facade then showed "Delete all not finished". Those
    three cases now stop with `cleared-meanwhile`, which the facade treats like `sentinel-changed` (no gate, no notice, the imports run once more).
    A marker that is there and was not is still `clear-pending`. Tests: three expectations in `library-imports.test.ts` changed from
    `clear-pending`, and a facade test for the retry.
  - *Oracle: the stored record's unknown nested keys.* For a record the imports replaced, an unknown key of a stored photo, section
    or music track must still be there with its value when the entry was merged (same id; same `dataUrl` for a photo; same kind, url and
    data for the track; no repeated ids). Mutation: the merge dropping unknown keys inside `mergeList` fails seed 22558 and a new imports test
    (a photo's name and a section's caption edited, `secretAsset` and `hiddenSection` must survive); `lostNestedUnknown` has its own unit test.
  - *Seed 71085 (fresh range), `no-memoir-lost`: harness gap, no product change.* The source held two versions of `m6`; the migration
    renamed the second to a copy, which the person removed. A stale step 2 tab then wrote both versions again, without the `feeling`
    field it does not know. The imports skipped that version by the renamed entry's time (`unchanged`, as designed) and the oracle,
    which matched a removed copy by exact content, called it lost. `isDead` now also counts a version of the original id whose time is
    the time of a copy the person removed one at a time (`removedIds`). A first version of this counted every dead copy, which made seed
    90740 (`--restore`: Delete all, a stale tab, then Add on the held memoirs, whose older duplicate is still in `pre-v4`) fail in turn; a Delete
    all kills every version, and Add brings back what it held, so only a one-by-one removal counts.
  - *Seeds run for round 1* (fresh ranges, both lock modes, final code, all passing): default generator 70000 to 71999 (4,000 runs, 111,338
    actions, 2,659 crashes, 149,560 commits), `--no-stories` 80000 to 81499 (3,000 runs, 73,461 actions, 1,455 crashes) and `--restore` 90000
    to 90999 (2,000 runs, 60,488 actions, 1,510 crashes). The first pass found 71085 (default) and, after its first oracle fix, 90740
    (`--restore`), both described above; the others passed. With the held-snapshot rule switched off, 3,000 default seeds from 70000
    fail only on 71085, so the fuzz does not reach the reviewer's state by itself; the unit test fails without the rule.
- **Review round 2 of this sweep: seed 110566 (`--no-stories`), `scrub` (product bug, a privacy gap).** The person removed `m2` and the
  scrub released its id; a stale localStorage copy with `m2` was then collected and held for an answer. `importSnapshot` lists the removed
  ids of a copy it keeps, but `collectLocal` and `holdStale` hold a copy without importing it, so `m2` stayed in the held key for good.
  `addHeld` now lists them. Reading the code for the same gap found two more: a removed renamed copy (and one an older build wrote again without
  a field), and a removed copy of the edited notice memoir, neither of which any path put back on the list (rules in 3.6). The final check of the fuzz
  now also fails a held copy with a removed renamed copy that is not listed. Tests: six in `library-imports.test.ts` for the three
  ways a copy is held, the crash in between, the keeper that stays and the ambiguous time; each part switched off fails at least one of them.
  - *Two oracle gaps, no product change, both also in the build before this round.* An edited notice memoir is one memoir with two ids (the
    notice's in old copies, one made from its `createdAt` in the library). Seed 400202 (`--restore`): Add brought a held one back and the oracle
    revived only the old id. Seed 300744 (default): an edit older than the removal of the library copy is kept out by that copy's tombstone, and the
    oracle looked for a tombstone under the old id. `libraryId` in `library-fuzz.ts` now gives the id the library uses. All three seeds are pinned.
  - *Seeds run* (both lock modes). First pass, with the product fix: `--no-stories` 110000 to 111499 all pass; default 300000 to 301199 fail only on 300744;
    `--restore` 400000 to 400999 fail only on 400202. With the final oracle: default 300600 to 301299, `--no-stories` 110200 to 110999 and
    `--restore` 400000 to 400699 (4,400 runs, 118,962 actions, 2,638 crashes) all pass. With the renamed rule switched off, 1,000 `--no-stories` seeds
    from 110000 and 350 default seeds from 200000 still pass, so the fuzz does not reach that state by itself; the unit tests are the proof.
- *Seeds run* (the final code, both lock modes, 14,000 runs): default generator 20000 to 22999 (3,000 seeds, 6,000 runs, 165,959
  actions, 3,853 crashes, 219,493 commits, 430 s), `--no-stories` 20000 to 21999 (4,000 runs, 96,458 actions, 1,793 crashes, 251 s) and
  `--restore` 30000 to 30999 (2,000 runs, 60,096 actions, 1,380 crashes, 166 s) all pass. The first pass, before the fixes, failed
  as follows: default 20000 to 22999: 21830 and 22558 (the oracle gap, both modes); `--no-stories` 20000 to 21999: the same two;
  `--restore` 30000 to 30999: 30632 (both modes). 24092, in neither range, was the finding itself; it fails before and passes after.
  Mutation checks of the new tests (each one-line, each fails): Keep's `LibraryClearPendingError` back to a plain `Error` fails the
  clear unit test, the facade test and the seed-24092 pin; the facade's `noteRefusal` removed fails the facade test; the facade's
  ignoring of `skipped: 'clear-pending'` (the old behaviour) fails the facade test on `answerOldHeld`; the scrub's "retire owed" guard
  switched off fails the imports test and seed 30632.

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
4. Serve A. Open: library identical, no migration, no new database. **Check `indexedDB.databases()` on every engine** (Chrome, Firefox,
   Safari, both WebViews, Electron): the facade uses it to answer "no library" without opening anything, and falls back to an aborted
   open where it is missing or where the old live record is the sentinel. **Also check that the listing is complete**: after a
   migration the listing must include `memoir.library` (5d's page should print `indexedDB.databases()` beside what a plain open
   finds). On each engine also look in devtools that `memoir.library` is not listed after the launch, an edit and a
   Delete all.
5. Serve B. Open: migration progress, library identical, `memoir.library` exists, the old key is a sentinel
   with one notice memoir.
6. Serve **A**. Open: library identical (rollback B to A). Add and edit a memoir. Run
   `npm run rollback:web` against a fake deployments list: it refuses a target older than A (and, before
   B, a target older than step 2 plus P1a).
7. Serve **step 2 plus P1a** (below the floor). Open: the notice memoir only, no error. Save one memoir.
   Back in B later (step 8) **no `old-removed` notice appears** for the 30 source memoirs (N1 case a).
8. Serve B again: the library is back, plus the memoir from step 7, and the sealed memoir is still sealed.
9. Serve step 1 in a second tab that was opened before B and still holds the old library, delete one memoir
   D there, save. Back in B: an `old-removed` notice listing **exactly D** (not the memoir from step 7),
   nothing deleted until the person says Remove, nothing lost (N1 case b).
10. Delete all in B: both databases empty after reload; a crash drill (kill the tab in the middle with the
    DevTools protocol or a test hook) replays the intent. Then repeat step 9's stale tab: `old-held`, no
    resurrection.
11. Two tabs: tab 1 on the old build keeps editing while tab 2 on B migrates. Nothing is lost.
12. Repeat 5 and 6 once with quota forced low (`Storage.overrideQuotaForOrigin` in the DevTools protocol).

Repeat 5 and 6 in the Electron build (packaged, so `file://`), the Android emulator and the iOS Simulator
WebViews (docs 15 acceptance), each with their own origin.

**As built (5.4)** (`app/e2e/rehearsal/`, `app/playwright.rehearsal.config.ts`). The rehearsal is a Playwright suite of its
own, in Chromium only. `npm run rehearse` in `app/` builds and runs it; `npm run e2e` does not. Set `MEMOIR_E2E_CHROMIUM` to
a Chromium binary where Playwright has none of its own.

- *Builds.* All are made into `node_modules/.tmp/rehearsal`. A is today's source as it is. B is the same source built with
  `e2e/rehearsal/vite.migrate.config.ts`, which reads `MIGRATE = false` as `true` while it builds; no product file changes.
  The old ones come from git history (`git archive` into a temporary folder, built with today's `node_modules`): step 1
  (`fb40176`), step 2 with P1a (`4816db7`) and the feature batch (`5dbdf4c`). A checkout without those commits cannot run it
  (`git fetch origin master deploy/step-1`), so it is not in CI.
- *How.* Each scenario has one browser profile with real IndexedDB and one server whose build is switched, so the origin and
  port never change, and a tab that is already open stays on its old build. The library is 30 memoirs with two photos each,
  some with people, places, a feeling and own words, restored from a backup file into the feature batch and one of them
  sealed there. "The same library" means that this build's own backup of it reads back equal, field by field.
- *Covered.* Step 4: A leaves the old record byte for byte, and `indexedDB.databases()` lists no `memoir.library` after the
  launch, an edit and Delete all. Steps 5 to 8: B migrates, the sentinel is written, A after B reads, adds and edits, B again
  has it all, and a save by step 2 with P1a is collected with no `old-removed` notice (N1 case a). Step 9: a step 1 tab that
  deletes one memoir gives a notice that lists it alone, and nothing goes until Remove (N1 case b), also when the library
  has a sealed memoir that the tab cannot read. Step 10, in part: Delete all leaves no memoir in either database, and the stale tab's next save is only
  held (`old-held`). Also: the per-device gate holds B back 13 days after a write without the build tag and lets it migrate
  later; and the whole browser killed (`SIGKILL`, so Linux or macOS) at four places in the migration (first batch, second
  batch, commit, sentinel) loses nothing on the next launch.
- *Not covered.* Firefox, Safari, both WebViews, Electron and phones. A low quota (step 12). The pass-through against step 2
  without P1a (step 2 of the list) and P1a against a sealed envelope (step 3). `rollback:web` (step 6). A kill in the middle
  of Delete all (step 10). An old tab that keeps editing while B migrates (step 11). The migration's progress banner.
- *Fault it found, now fixed.* The library has a sealed memoir, and a step 1 tab that loaded it cannot read the envelope.
  After the migration that tab's save writes a list without it (the old record no longer has the envelope to carry over), and
  the `old-removed` notice listed the sealed memoir too, so Remove deleted it. A sealed memoir is now never a candidate (3.6).

## 6. Risks

| Risk | Why it matters | Answer |
|---|---|---|
| A bug in migration or import | A wrongly verified copy plus a retired old record is permanent loss. | The old record is copied to `pre-v4` before it is replaced and kept at least 90 days, and C deletes only after a content check, no pending import and a backup. Verification compares raw data, per batch. The crash sweep, the inbox tests and the fuzz run before A ships. |
| Old builds strip fields and show seals | Rollback or a stale tab opens a sealed memoir and loses names and feelings. | Release 2 (P1a with S1 inside step 2) and release 3 (envelope) come first, with a 4-week wait on the web. The rollback floor is enforced from release 3. Until old builds are gone, the per-record stamp and the "previous version had the field" rule protect what they can in the imports. |
| No telemetry | We cannot know when stale builds are gone. | Fixed waits, plus a per-device gate for B (no stamp-less write seen in 14 days); the sentinel and the inbox stay forever. |
| An old desktop exe on the same profile | A portable or installed exe from before P1a, started against the same `file://` profile, runs old code on new data. A web rollback script cannot stop it. | It behaves like a stale tab: it sees the library it can read, writes what it saves, and the imports collect it. Note it in the release notes of release 3 and B. |
| Electron packaged app uses `file://` | Chromium may treat `file://` as an opaque origin: `navigator.locks` can be unavailable and `estimate()` can differ. The library itself is per `file://` origin and does not depend on the server port; only the dev mode (`http://`) has another origin, which is a separate library. | Check `navigator.locks`, `estimate()` and IndexedDB on the packaged build in phase 5d. If locks are missing, the lease path is the normal path there. |
| iOS WKWebView memory and quota | Not measured; no 127 MiB wall known, so a very large old record may be loadable only once. Safari drops connections in the background and may have no Web Locks (iOS 15.0 to 15.3) or `estimate()`. | The hidden debug page measures on devices before B. Per-batch verify and release, the attempt back-off, connection `close` handling, the lease and a quota path that relies on `QuotaExceededError`. |
| Empty version-1 `memoir.library` left by an aborted open (found in 5d review) | An engine that keeps the empty database after an aborted open makes `peekLibraryMeta` say "absent" while `createLibraryStore.connect` opens it at v1, runs no upgrade and fails on the `meta` store: the library is stuck until the database is deleted. Not seen in Chrome; unknown elsewhere. | Not handled in 5d: reopening at a higher version would put the database above `LIBRARY_DB_VERSION`, and later opens at the constant would fail with a VersionError. Release B decides: either `connect` deletes and recreates an empty v1 library (only when the old record is still live), or the look treats a missing `meta` as absent. Needs a test against a real engine, not the fake. |
| Backup file held in memory | `runLibraryBackup` holds the whole ZIP as one `Uint8Array`; the ZIP32 limit is 4 GiB. Large libraries may not back up on phones. | Not part of the layout change; stream to disk in a later task. |
| `estimate()` is approximate or missing | Early warnings may be wrong. | Own `stats` as the second source; warnings use the larger of the two ratios. |
| Two databases cannot share a transaction | The one place a crash can leave them disagreeing. | The commit is one transaction in the new database; collecting the old record is one transaction in the old database; pending work is defined by what is present; both orders are covered by the crash sweep. |
| Safety copies keep deleted memoirs | A deleted memoir lives on in `pre-v4`, held snapshots and `salvage`. | The in-session idle scrub (3.6), the plain sentence "until Memoir tidies up, usually within a day", Delete all clears everything now, C ends it. |
| Deletion detection names the wrong memoir | "Remove them here too?" with the wrong ids would delete real memoirs. | Lineage rules in 3.6: a snapshot with the notice id has no candidates, the base is never replaced, tombstoned and scrubbed ids are excluded, Keep is the default and the ids are listed; both rehearsal cases are tests. |
| Unknown future `format` | A downgrade writes into a layout it does not understand. | The `format` gate: read-only, no retire, no imports, no migration; with an update message. |
| Old restore of a new backup | A version 2 backup (sealed memoirs) is refused by old builds. | Intended (fail closed). The message is today's "made with a different version". |

## 7. Decisions and open questions

**Decided (owner, after review and the second review):**

- Rollback floor is A, enforced by the rollback script, and from the feature batch on the floor is step 2
  plus P1a. Below A shows one valid notice memoir instead of a thin mirror.
- Delete all in an older build: ask, Keep is the default, with a Back up first button.
- Release C only after at least 90 days with the content check, no pending imports and a post-migration
  backup; otherwise 180 days.
- Photos as data URLs with an `encoding` field. Thumbnails are generated lazily in the UI phase.
- Duplicate ids are renamed and mapped in imports. No squeeze mode in the first release.
- Fake IDB: in-house for fault injection, plus a conformance suite against `fake-indexeddb` (dev dependency)
  and real headless Chrome.
- Separate native store releases for A and B. Device measurements come from a hidden in-app debug page,
  before B.
- **`old-held` keeps no default.** Closing the notice decides nothing and it returns later; a new Delete all
  clears held snapshots.
- **The scrub of deleted memoirs runs in-session** at the next idle moment, then daily.
- **Waits:** 4 weeks on the web before the feature batch (and one native release); a **per-device gate for
  B**: migrate only if no write to `memoir.archive` without the P1a build tag was seen on that device in the
  last 14 days. Two weeks on the web and one store release between A and B.
- **P1a goes inside step 2**, together with S1, because step 2 has not been deployed. "2.5" is only the
  fallback if step 2 ships first.
- **Backup manifest version 2 is accepted:** old builds refuse a file that contains a sealed memoir.
- **Copy review list** (every new message, before it ships). Reviewed in 5c against docs 16, with the status of each (the wording tests
  are in `copy-review.test.ts`): the notice memoir (reviewed, kept; only an older build shows it, in B); `old-delete-all` (title and
  body shared a sentence, fixed); `old-removed` (kept); `old-held` (the `older-than-clear` line tightened, the others kept);
  "library not found" and "library rebuilt from the copy of <date>" (kept); "migration blocked" for quota, memory and verify (kept,
  not shown while the switch is off, to be seen again in the Release B rehearsal); quota amber and red (new in 5c, reworded in review as "Storage is getting full." and "Storage is almost full."); "value too large"
  and "save this memoir to a file" (kept; the button reads "Save to a file"); **the privacy sentence in Settings (deferred: 5a to 5c
  wrote no new sentence about what is stored, so there was nothing to review; `privacy.ts` is untouched, and Release B, which changes
  where the memoirs live, should read it again)**; the rollback-script refusal (developer-facing, kept); the backup reminder chip (new
  in 5c).

**Still open:** nothing blocks the design. Build-time questions that will come up and are left to the phase
reviews: the exact wording of every message above, the thresholds in 3.12 once device numbers exist, and
whether the optional `touched` set (3.9) is worth adding after P1a.

## 8. Phased task list

Each phase is one builder plus one reviewer, with its own tests. Nothing is user-visible until the release
it is listed under. "Start now" means no other phase must finish first.

| # | Phase | Output | Depends on | Ships in | Start |
|---|---|---|---|---|---|
| 0 | This design and `tools/storage-measure` | docs/19, script | none | none | done |
| P1a | **Storage-path pass-through**, per-record `_w` stamp and **S1** (3.9) | `stored-records.ts` (step 2 form), wiring in `updateIndexedArchive`, `updateLocalArchive`, local writers; `derivedFrom` option; `upsertMemoirInArchive` replaces only the matched memoir; envelope build tag `w`; corpus and round-trip tests | none | **release 2, inside step 2** | **now** |
| P1b | **Honest save error** and backup nudge | "value too large" mapped separately from quota, "save this memoir to a file" action, nudge at about 100 MiB; tests with a `maxValueBytes` fake | none (benefits from 2b) | release 3 | **now** |
| S | **Sealed envelope** (3.9 S2 and 3.10) | the `SEAL_AWARE` form of `stored-records.ts` (wrap, unwrap, seal/unseal, plain-to-envelope upgrade), backup layout and manifest version 2, reader refusing versions above 2, restore and import dropping the notice id, `.memoir` export check, tests | P1a (shares the reader) | release 3 | **spec complete; build once P1a has landed** |
| RF | **Rollback script and floor file** (3.8) | `npm run rollback:web`, `release-floor.json`, tests with a fake deployments list; the same change in the `deploy/step-1` copy of docs 18 | none | release 3 (floor = step 2 plus P1a) | **now** (small) |
| 2a | **Fake IDB, structure** | `test-support/fake-idb.ts`: multi-database, versions, key paths, indexes, ranges, cursors, atomicity; existing storage tests moved onto it | none | none | **now** |
| 2b | **Fake IDB, failure knobs** | quota, max value, crash before/after commit across databases, dropped connections, failOn, fake locks and estimate | 2a | none | **now** (after 2a) |
| 2c | **Conformance suite** | same operations against the fake, `fake-indexeddb` and headless Chrome | 2a | none | after 2a |
| 3a | **Store: types, codec, open, format gate** | `library-store.ts`: database, record types in 3.2, stored body to `Memoir` and back, `format` gate, `close` handling | P1a (reader), 2a | none | spec now, build with 2a |
| 3b | **Store: list, load, save, remove** | `list`, `load`, `loadAsset`, `save` (4.1 transaction, 4.2 placeholder merge), `remove` with tombstone and scrub entry, stats | 3a, 2b | none | wait |
| 3c | **Store: merge and each** | `merge()` for restore, `each()` for backup, salvage | 3b | none | wait |
| D | **Delete all** (3.11) | new marker and intent, both-database clear, fresh sentinel **only when authoritative** (N3), non-authoritative mode with no sentinel, replay, `old-delete-all` notice and answers; tests | 3b | none | wait |
| 4a | **Migration: copy, verify, commit** | source selection, batches with per-batch verify and release, commit, quota block and auto-clear, attempts and back-off; the **crash sweep** for these steps (including M3) | 3c, 2b | none | wait |
| 4b | **Retire, inbox, imports** | sentinel, append-only inbox, pending tracking, import rules (watermark, renames, tombstones, per-record stamp and `seen` rule, P1a recursion), **lineage-safe deletion detection (N1)**, localStorage collection, `old-removed` and `old-held` notices, scrub task; **old-build pins** with the step-1 fixture; the M1, M2, M5, M7, N1 (both cases) and N2 tests | 4a, D | none | wait |
| 4c | **Lease** | no-Web-Locks path with fencing and renewal; tests with fake locks absent | 4a | none | wait |
| 4d | **Migration fuzz** | the generator and the old-against-new comparison in 5.3 | 4a, 4b | none | wait |
| 5a | **Facade** | `storage.ts` chooses legacy or v4 per `meta`; `updateArchive` shim; `MIGRATE` switch and the per-device gate | 4b | A | done (see As built (5a); the chooser is `library-facade.ts`) |
| 5b | **Backup and restore** | `each()` backup, per-memoir `merge()`, async-iterable `createLibraryBackup` | 5a, S | A | done (see As built (5b); `facade.backup()` and `facade.restore()`) |
| 5c | **Quota and reminder** | 3.12 and 3.13 in `storage-health.ts` and Settings, with the copy review | 5a | A | done (see As built (5c); `planStorageUi`, `LibraryBackupBar`, `storage-effects.ts`; a save is not refused beforehand) |
| 5d | **Hidden debug page** | an in-app page (not linked) that runs the measurements, `navigator.locks` and `estimate()` checks, and the value-size wall on the device and prints the result. Open it by adding `#storage-check` to the address and reloading; in a native build (Electron, Android, iOS) use devtools: `location.hash='#storage-check'; location.reload()` (iOS needs an inspectable WKWebView). It is entered only on load, never live from the running app. It uses only scratch databases named `memoir.storage-check*`, clears leftovers on open, and tries 8 to 128 MiB (160 MiB is an opt-in checkbox) | none (reuses the `measure.mjs` logic) | A | done (see As built (5d); Chrome measured, other engines need a device) |
| 6 | **Release A** | Build, rehearsal steps 1 to 4, deploy, record the A version id | 5a to 5d, which carry **N1** (4b) and **N3** (D) | A | wait |
| 7 | **Release B** | Flip `MIGRATE`, progress banner, `release-floor.json` and `rollback:web` script, full rehearsal 5 to 12 including Electron and both WebViews; device numbers from 5d reviewed | 6 plus its waiting time | B | wait |
| 8a | **Summaries in state** | `App.tsx` holds `MemoirSummary[]`; Reader and Editor `load(id)` | 7 | UI refactor | wait |
| 8b | **Lazy photos** | `loadAsset`, LRU, lazy thumbnails; Year, Month book, search on summaries | 8a | UI refactor | wait |
| 9 | **Release C** | `pre-v4` removal with the content check in 3.6 | 7 plus its waiting time | C | wait |

Can start now: **P1a (with the per-record stamp and S1), P1b, RF, 2a (then 2b), 5d**, and S as soon as P1a
has landed (its spec is complete in 3.9 and 3.10). Release A waits for N1 and N3. Smallest useful path: P1a
and P1b now (P1a stops field stripping for every build from then on and ships inside step 2, P1b stops the
live wall from being mistaken for "no space"), then S and RF, then 2a to 5d in order, then release A, then B.
