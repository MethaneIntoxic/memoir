# Browser tests, accessibility checks, dialogs and shortcuts

What this covers: Playwright tests of the built web app in Chromium, an axe accessibility check on every main screen and dialog,
the rule that every modal dialog traps focus, and one rule for how the keyboard is read. Code is in `app/e2e/`, `app/playwright.config.ts`,
`app/src/memoir/keys.ts` and `app/src/memoir/ui/modal-focus.ts`.

## Running them

```
cd app
npm ci
npm run e2e          # builds app/dist, then runs every browser test
npm run e2e:run      # the same, with the dist that is already built (after you changed only a test)
npx playwright test e2e/dialogs.spec.ts            # one file
MEMOIR_AXE_INCOMPLETE=1 npm run e2e:run            # also list what axe could not decide (see below)
```

From the repository root, `npm run e2e` does the same.

- The tests serve `app/dist` themselves (`e2e/support/serve.mjs`, on port 4179, or `MEMOIR_E2E_PORT`), with the single-page fallback the
  real site has. A test that changes the app has to be run against a fresh build: `npm run e2e` always builds.
- Playwright is pinned to **1.63.0** in `app/package.json`; its Chromium must be the one for that version
  (`npx playwright install chromium` on a new machine; CI installs it with `--with-deps`). On a machine that has a Chromium binary but not
  Playwright's own browser folder, set `MEMOIR_E2E_CHROMIUM` to the binary's path.
- They run in Chromium by default. CI also runs all of them in Firefox and WebKit; `MEMOIR_E2E_BROWSERS=firefox,webkit` picks the engines
  where Playwright has them installed.
- Traces, screenshots and video are off. A failed test leaves its page snapshot in `app/node_modules/.tmp/e2e-results/`.
- Service workers are blocked (`serviceWorkers: 'block'`), so every spec sees the site as served; `offline.spec.ts` allows them.
- Every test gets a fresh browser profile, so tests can run side by side. A test that restores a backup opens a second, empty profile with
  the `newProfile` fixture; it is set up and watched exactly like the first.
- The browser clock stands still at one day (`FIXED_NOW`, 14 May 2026, noon UTC), so a run that crosses midnight cannot change what
  "today" means. The sealed-memoir test moves it forward itself.
  - Limit: `setFixedTime` freezes `Date` for the whole test, and timers still run. A test that needs time to pass for the app (a
    reminder that appears after a delay, an expiry) must not rely on it: install the clock with `context.clock.install({ time: FIXED_NOW })`
    and move it with `page.clock.runFor(ms)` (or `fastForward`). `install` also controls timers and `requestAnimationFrame` timing, so the
    slideshow and the animations stand still until the test runs the clock.
- The writing service is answered by the tests (`e2e/support/app.ts`): healthy, one story for any three photos. No model and no network
  are used:
  - a request to any host but 127.0.0.1 is refused and fails the test;
  - a call to an `/api/` address the mock does not know is answered 404 and fails the test;
  - a test also fails if a page throws, logs a console error, gets any 4xx or 5xx answer, or has a request fail. The only exceptions are
    the mock's own missing job route (the app then uses the one-shot route) and failures a test lists for itself with
    `test.use({ expectedFailures: [{ path, status }] })`.
- Not in `npm test`: the unit tests stay fast and need no browser. CI runs the browser tests as a separate job, "App browser tests
  (Chromium)", in `.github/workflows/web-checks.yml`.

## What the tests cover

| File | What it does |
| --- | --- |
| `journey.spec.ts` | First launch with an empty library. Writing a memoir with a note, three photos and own words; adding a feeling (Reader) and people (Editor); editing; reload; the memoir is still there. A sealed memoir (the date is refused if it is today; the Library and Reader show only the seal; opening early asks first; on the day it opens). Delete one memoir (cancel, then confirm), then Delete all (cancel, then confirm, also after a reload). Backup to a file and restore in a fresh profile, with and without a password (a wrong password is refused). Settings, including the storage line ("About 41 MB used. About 2 GB of space left."). The low-storage bar (`navigator.storage.estimate` is mocked) and "Not now". The backup reminder (a date in localStorage) and clearing it by backing up. |
| `a11y.spec.ts` | axe-core on: Library (empty, with memoirs, with the low-storage bar, with the reminder, with a sealed memoir, year view), New memoir (empty and with photos and details), Reader (not saved, saved, sealed), Editor, Settings (also with the password fields and after a backup), and every dialog (Share, slideshow, Seal also with its error, Delete all, a day with two memoirs, Month book, the backup password question also with a wrong password). Also in dark colours and on a 390 px wide screen. |
| `dialogs.spec.ts` | Focus traps, see below. |
| `outputs.spec.ts` | The own words, feeling, people and places in every output, for a memoir that has all of them: the slideshow's last card (steps, keys, focus and axe as before; it keeps the names), the carousel's last image (the tray says 4 images; the zip's manifest marks it `day-card`; no names), the poster (six people typed and none drawn, no count; long words shown whole, Hebrew set from the right), the video (its closing frame; no names), a memoir whose only field is people (no card and no line in the files, a card in the slideshow), and the Share dialog's finished state for images, poster and video under axe. A memoir with none of the fields makes the same three images and no card. A sealed memoir offers no output and shows none of its words. The canvas outputs cannot be read from the page, so the page is told to write down every `fillText` call (`support/canvas.ts`) and the tests read what was drawn. |
| `everyday.spec.ts` | The "Skip to content" link. Ctrl + S in the Reader and while typing in the Editor. Switching the backup reminder off. Deleting a chapter (focus, undo, down to the last one, save, reload). In a library of 24 (put there by `support/seed.ts`): search by story, by name and by date, and coming back from a memoir to the same search, place and row. |
| `safety.spec.ts` | Unsaved changes after a reload and after a closed page (same screen, or the Library's bar); a second open page does not take them; an unfinished New memoir, and discarding it; earlier versions (look, bring back, undo); putting a deleted memoir back with Undo and from Settings; Delete now and Delete all leave nothing in `memoir.extras`, a copy that was due later included; the photos a deleted or discarded memoir was made from do not come back as unfinished work. axe on the Library with the bar, the Editor with a version open, and Settings with a deleted memoir. |
| `by-hand.spec.ts` | A day with one photo written by hand (no model), in the Editor, the Reader and the slideshow. A memoir that is only photos has its story written later, into the same memoir. Changing a photo: turn, crop, undo, Escape, another photo, adding photos. axe on the Editor and Reader of a memoir written by hand and on the dialog. |
| `looking-back.spec.ts` | Making a trip from several days, its page after a reload, the slideshow through its days (Back closes it), its book, renaming it, giving it another day, ending it. A trip typed in the Editor and its link in the Reader. The pages of a person and a year. Many photos with real camera dates sorted into days, photos swapped, a day set by hand, all added at once. The new pages at 360 px. axe on each. |
| `offline.spec.ts` | Offline use (docs/22), Chromium only, each test on a site of its own (`support/site.ts`). After one visit, with no connection: the app reloads, a saved memoir and its photos open, the Editor and Settings (not loaded before) open, New memoir and the rewrite buttons say writing needs a connection, `/api` is not answered from a cache. A new build is picked up while a tab on the old one keeps working, and the old cache goes once all tabs close. A rollback to a build with no `sw.js` (404 or the page in its place) and the kill switch both remove the worker. |
| `voice-note.spec.ts` | With the browser's fake microphone: record, stop, the player loads, save, reload; remove and undo; recording again; leaving the editor while recording; a refused microphone; a browser with no recorder; the downloaded web page holds no sound; axe on the Editor with a note. WebKit on Linux has no `MediaRecorder`, so there only the plain sentence is checked. |
| `keyboard.spec.ts` | A memoir made and saved with the keyboard alone (the system file chooser aside). Every Tab stop on each main screen shows a focus ring. Undo and redo on QWERTY, AZERTY, Dvorak and Russian layouts, not inside a text field, not while an input method composes. The slideshow's keys (Space, arrows, M). |

## Accessibility check (axe)

`e2e/support/axe.ts` injects axe-core (pinned, `axe-core` in `app/package.json`) and runs it against WCAG 2.0 and 2.1 A and AA, 2.2 AA
and axe's best-practice rules. A failure lists the rule, how serious axe thinks it is, and the elements. One test visits several
screens and reports all of them. For a dialog that is open the scan is limited to the dialog (`within`), because the page behind it is switched
off and axe's whole-page rules (one main landmark, a level-one heading) would then describe the part that is off.

**Found and fixed** (all were real, and each is now held by the checks):

1. Library rows: the open button had an `aria-label` that did not contain the words it shows (date, voice, summary), which fails WCAG 2.5.3
   (Label in Name) for people who control the page by speech. A name made of everything the row shows was too long to listen to, and
   axe wants every word the button holds to be in its name. So the button now holds only the title and is named by the date and the title
   (with the year, which the list does not show, added for screen readers); the voice and the summary sit beside it as
   ordinary text, read when a person swipes on (not as a description: VoiceOver skips those when "Speak hints" is off). The button's `::after` covers the whole row, so a click anywhere on the row still opens it and
   the focus ring is still drawn round the whole row (`library.css`, `.diary-card`).
2. The slideshow's speed button said "Change speed" while showing "1×". It now says "Change speed, now 1×".
3. The backup password question was a `<form role="dialog">` (a form cannot be a dialog) and its header counted as a second page banner. It
   is now a `<section role="dialog">` with the form inside, like the other dialogs.
4. Two labelled blocks (the photo grid on New memoir, the slideshow's progress bar) were plain `div`s with an `aria-label`, which screen
   readers ignore. They are `role="group"` now.
5. Not axe, but found by the Tab test: the calendar button inside a date field had no focus ring. It has one now (`index.css`).

**Not fixed, on purpose**

- axe cannot decide the contrast of three things, and they are not failures. The big date numerals on a day's colour (white on the day
  colour, about 5.5:1 for the example row; every day colour is held to AA by `day-colour.test.ts`), the selected voice on New memoir
  (black on white), and the slideshow's subtitles, which sit over a photo. `MEMOIR_AXE_INCOMPLETE=1` lists these.
- The browser's own `confirm()` boxes (delete one memoir, open a sealed memoir early, discard unsaved changes) are not Memoir's dialogs and
  are not scanned or trapped.
- Not covered: the print preview; a
  screen reader itself (axe checks rules, not what a person hears); Windows high-contrast mode; Safari itself, on a Mac or an iPhone (WebKit on
  Linux stands in for it, and has no video recorder, share sheet or Apple media).

## Dialogs

Every modal dialog traps focus, closes on Escape where closing is allowed, switches off the page behind, and gives focus back to the button
that opened it.

| Dialog | How |
| --- | --- |
| Share, Delete all, the backup password question | `useModalFocus` (`ui/modal-focus.ts`): focus goes in (to Close, Cancel, or the password field), Tab and Shift + Tab loop, Escape closes (Share waits while a file is being made, as its Close button does), `.app` is made `inert`. The dialog can also take focus itself (`tabindex="-1"`): when the control that has focus switches itself off, as every Share button does while a file is made, focus moves to the dialog instead of falling to the page. |
| Seal, Month book, a day with several memoirs | Native `<dialog>` with `showModal()`: the browser makes the page inert, handles Escape and returns focus. The browser lets Tab go on to its own controls, so they also call `keepTabInside`, which loops it. |
| Slideshow | Its own version (it also reads the arrow keys, Space and M): inert page, Tab loop, Escape, focus returns to Play. |

Who gives focus back, and why it is not always the dialog:

- **Share and Delete all:** `App.tsx`. The shell switches the page off in the same step that asks for the dialog, which takes focus off the
  button before the dialog's code has loaded, so the dialog never sees it. `rememberModalOpener` keeps the button and returns focus to it
  (with a fallback to the toolbar or the Settings link if the button is gone). The Share and Delete all tests check the result.
- **The password question:** the Settings screen. The Restore backup button is switched off for the whole restore, including while the
  question is asked, so it cannot take focus then. When the restore ends, whether it worked, was cancelled or failed, `useFocusBackWhenDone`
  puts focus back on the button, unless a person has moved it elsewhere. The slow-restore test holds the restore for over a second.
- **Seal, Month book, day chooser:** the browser.

## Keyboard shortcuts

One module, `app/src/memoir/keys.ts`. Two rules:

- **Named keys** (Escape, Tab, Enter, Space, the arrows) are matched by `event.code`, the physical key, which does not depend on the layout.
  A phone keyboard sends no `code`, so the `key` name is accepted too.
- **Letters in a shortcut** (Ctrl or Cmd + Z or Y, M in the slideshow) go by the letter printed on the key, `event.key`, so Ctrl + Z is
  undo on AZERTY and Dvorak, where a person presses the key that says Z. On a layout with no Latin letters (Russian, Greek, Hebrew,
  Arabic ...), `event.key` is a letter of another script, so `event.code` stands in (`KeyZ`, the key where Z sits on a QWERTY board).
  It stands in only for a single letter of another script, or for a key the browser cannot name (`Unidentified`, empty). A punctuation key
  is never turned into a letter: Dvorak's `;` sits at `KeyZ` and AZERTY's `,` sits at `KeyM`, and Ctrl + ; is not undo nor `,` mute.
  Using `code` alone would make Ctrl + Z the wrong key on AZERTY and Dvorak; using `key` alone would give a Russian typist no undo.
- Nothing fires during an input-method composition (`isComposing`, or `keyCode` 229): Enter or Escape there belong to the input method.
  Ctrl, Cmd or Alt held with an arrow, Escape or M is left to the browser (Alt + Left is Back).
- Undo and redo do not fire inside a text field, where the browser has its own.

| Shortcut | Where | Reads |
| --- | --- | --- |
| Ctrl or Cmd + Z, + Shift + Z, Ctrl + Y | Editor | letter, `code` as fallback |
| Escape | Share, Delete all, password question, slideshow | `code` |
| Space, Left, Right, Tab | Slideshow | `code` |
| M | Slideshow | letter, `code` as fallback |
| Left, Right, Up, Down | Voice choice on New memoir | `code` |
| Enter | Add a person or place | `code`, not during a composition |

There is no Save shortcut (Ctrl + S) in the app today; if one is added it belongs in the letter group above.

## The new fields in the outputs

What the slideshow, the carousel images, the poster and the video show of a day beyond its photos: the person's own words, how it felt, and who
and where it was with. One reader, `memoir/day-details.ts`, for all four: `dayDetails` for the slideshow, which is watched on the device, and
`sharedFileDetails` (the same, with the people taken out) for the three drawn files that can be sent on. The web page takes the same rule
(`withoutPeople`). Pure layout in `memoir/day-layout.ts` and `memoir/canvas-text.ts`,
checked by `day-layout.test.ts`, `canvas-text.test.ts`, `day-details.test.ts` and `day-outputs.test.ts`.

| Output | What it shows | When there is nothing to show |
| --- | --- | --- |
| Slideshow | One more step after the last photo: a card on the day's colour with "In your words", the words as typed, and one line "Felt good · With Maya, Sam · In Lisbon" (the only output with names). Own words are set smaller when long. On a short screen or with large text the card scrolls instead of cutting text off: it is a labelled region the keyboard can reach, centred only while it fits (`outputs.spec.ts` opens it at 740 by 360 and at 200% text). While it shows, the arrows say "Previous" and "Next", and the tap zones are not drawn over it. Focus never falls to the page: arriving at the card from a tap zone puts focus on the card, and leaving it (a key or the timer) puts focus on the footer's Next or Previous. Space on a card with more to read scrolls it (otherwise it pauses and plays, as elsewhere). The card stays for the photo time (5.6 s) and 15 ms for every character, up to 8 s, at the speed set (`cardDurationMs`), and does not move on while it has focus or has been scrolled; Play lets go of a scrolled card. Where the player moved focus to the card itself, it waits only if the focus ring shows (keyboard use), so a click or tap through the photos does not stop the show there. Same pacing, controls, keys and focus trap; the progress bar gets a step "Go to the last card". | No card, no step: exactly as before. |
| Carousel images | A last image, `NN-title-day.png`: the date band, the title, the own words as large as they fit, and the line "Felt good · In Lisbon". The zip's `manifest.json` counts it in `slideCount`, gives `photoCount` for the photos alone, and marks it `kind: "day-card"`. The Share row says "One image per photo, and one about your day" when there is a card. | No extra image. |
| Poster | The line "Felt good · In Lisbon" under "3 photos · Romantic" in the day-coloured header, and the own words in a block under the photos (a 2 px rule, then the text), above the quote. | No line, no block, no gap: the poster lays out to the pixel as it did (`day-layout.test.ts` compares it with the old arithmetic). |
| Video | The last frame (date and title on the day's colour) also carries the own words and the line "Felt good · In Lisbon". It stays 2 s, and with own words 15 ms more for every character, up to 6 s. | The last frame is the date and title alone. |

Rules, held by the unit tests:

- **Shared files leave out people's names.** The poster, the carousel images (the day card too), the video and the web page never carry a name from
  the People field, and never a count ("With 3 people"); feeling, places and own words stay. It is a fixed rule with no setting, in `withoutPeople`:
  the web page is rendered from that copy of the memoir, and `sharedFileDetails`, the only reader the three drawn files use, reads through it
  (`day-outputs.test.ts` checks that by reading their source; `outputs.spec.ts` downloads the web page). A memoir whose only field is people gets no
  card and no poster line, and the same web page as one with none of the fields. The print view (on a phone too, where it is handed over as an HTML
  file), the Month book and the backup files (with the `memoir.html` inside a `.memoir` file) are the person's own copies and still list every
  name. Names typed into the title, captions or own words are text and stay as written.
- **In the slideshow, people are counted past three**: "With Mum, Sam, Jo and 4 more". One name over the limit is named, not counted ("and 1 more" says less). Twenty
  names stay one short line. A line of names is wrapped to two lines at most and ends in "…" if it still does not fit; a break on " · " takes the dot.
- **Own words are kept as typed.** Line breaks stay line breaks (blank lines are dropped on an image). The words are set in the largest size that shows
  all of them; only when the smallest does not fit are they cut, with "…" on the last line. A word wider than a line is broken between characters,
  never inside one (an accented letter, a flag or a joined emoji is one).
- **Right to left**: text whose first letter is Hebrew, Arabic or another right to left script is set from the right edge on the canvas
  (`direction = "rtl"`), and is `dir="auto"` in the slideshow.
- **The poster's photos keep a minimum height** (110 px). If the grid would get shorter, the quote loses lines first, then the line under the
  title (to one line), then the own words (down to two lines), and last the quote goes altogether. That holds up to about 18 photos with the credit
  and a long quote (about 21 without the credit, 24 with no fields at all). Past that the cells get smaller than 110 px rather than drop a photo: the poster
  is every photo on one image. The app makes memoirs of a handful of photos, but an imported `.memoir` file has no cap (`day-layout.test.ts`, 20 and 200 photos).
- **Sealed memoirs**: every output refuses a sealed memoir (`MEMOIR_SEALED`), and the readers (`dayDetails`) give nothing back for one that is
  still sealed. A test (`test-support/stored-field-reads.ts`) checks that no output module reads `ownWords`, `feeling`, `people` or `places` from a memoir itself, by property, by brackets or by destructuring, or calls the sealed-aware readers; only `day-details.ts` does.
- **Nothing leaves the device**: the fields go into the file or the screen the person asked for. They are not sent to the AI (docs/19, own words), and
  the web page already carries them (without the names), and print preview and Month book with the names.

Pictures of each output are made by `MEMOIR_E2E_SHOTS=<folder> npm run e2e:run -- e2e/outputs.spec.ts`; nothing is written without that.

## Not part of this

Nothing is deferred: the Share dialog's finished states (images, poster, video) are scanned in `outputs.spec.ts`.
