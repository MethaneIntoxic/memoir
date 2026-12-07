/**
 * The name of the Web Lock every access to the library takes, old record and `memoir.library` alike, so
 * new and old builds exclude each other where the lock exists (docs/19 3.1).
 *
 * `storage.ts` uses the same string today as `archiveRecordKey` (it is also the IndexedDB key of the old
 * record). It is kept in one place here so the two cannot drift; `library-store.test.ts` pins that they are
 * equal, and the facade (5a) makes `storage.ts` import this constant.
 */
export const ARCHIVE_LOCK_NAME = 'memoir.archive'
