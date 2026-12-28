# Kept beside the library

Unsaved work, earlier versions and recently deleted memoirs live in a database of their own, `memoir.extras` (`app/src/memoir/extras.ts`), not in
the library's (docs/19). Neither layout of the library knows about it, and nothing in it can stop a save: a failure there means only that there
is no copy.

| Kind | What it is | When it goes |
| --- | --- | --- |
| `draft` | The open memoir with changes that are not saved, and the stored copy they were made on. One for each page that has it open. Written 0.7 s after a change and again when the page goes away. | When it is saved or discarded, or the memoir is deleted or sealed. |
| `compose` | The photos and words of a New memoir with no story yet. | When the story is written, or it is discarded. |
| `version` | What a saved memoir said before a save replaced it. | The first and newest stay, and at most 10 for each memoir (a burst of saves is thinned first), for the 60 memoirs edited last. All go when a save finds no room, and with their memoir. |
| `trash` | A deleted memoir, with its versions. | 30 days after it was deleted, on "Delete now", or when it is put back. |

Photos and recordings are stored once for each memoir and shared by its records, so ten versions with the same photos cost one copy.

## Rules

- **Delete all clears it first**, before the library. If that fails, Delete all fails and says so.
- **A deleted or discarded memoir takes the New memoir form with it.** The form still holds the photos it was made from, and without the memoir
  they would count as unfinished work and be copied again.
- **A deleted memoir that a restored backup brought back** stays as the backup had it. "Put back" then moves the deleted copy to its earlier
  versions, as the next launch would.
- **A page takes over only work of a page that is gone.** Each page holds a Web Lock while it is open; a record names its page. A browser with no
  Web Locks takes over any record.
- **A copy goes into the trash before the memoir leaves the library**, so a crash in between leaves it in both, never in neither. If there is no
  room for the copy, the person is asked whether to delete it for good.
- **A sealed memoir stays shut**: its unsaved draft is not offered, its versions are only reachable from the Editor (which a sealed memoir does not
  have), and Recently deleted shows its date and no title.
- **Bringing a version back is an edit.** Undo takes it back, and nothing is stored until Save. The memoir keeps its id and its seal.
- **After an older Memoir deletes a memoir** (it does not know this database), the next launch removes that memoir's versions, as long as the whole
  library could be read.
- **None of it is in a backup.** A backup holds the library as it is now.

The browser's "leave this page?" question is asked only while a change has not been copied yet.
