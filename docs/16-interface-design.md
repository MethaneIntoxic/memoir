# Memoir interface design — "Day book"

Source of truth for how Memoir looks, reads and behaves. Read it before changing any screen or
export. It supersedes older docs (`05-ux-content-and-editor.md`, `design-qa.md`).

## What Memoir is

A person picks 3–10 photos from one day. Memoir writes that day down — a title, a summary, a quote,
and a caption plus a few sentences per photo — in a voice they choose. They read it, fix it, and keep
it (images, video, poster, web page, PDF, backup file).

## The idea

**Memoir is a diary of days, and every day is coloured by its own photos.**

- **Structure (diary):** the date leads. Memoirs are entries in a day book, listed newest first, each
  led by its date in big condensed numerals on a ruled grid. Black type on white paper. No cards, no
  shadows, no rounded tiles.
- **Colour (your days):** the app has no brand colour. The only colour in the interface is the colour
  of a day, taken from that day's photos (`deriveDayColour()` in `app/src/memoir/day-colour.ts`). It
  fills the day's date block, the reader header and the chapter numerals. On New memoir, the day's
  colour appears as photos are added. Everything else is black, white and greys.

This is what makes Memoir look like no other app: the interface is built from the reader's own days.

## Rules that keep it from looking generic

1. **Type does the work.** Size, width and weight create hierarchy. No decorative icons, badges,
   gradients, glows, blobs, illustrations, emoji, or "hero art".
2. **Square and ruled.** Corners 0 (photos, blocks, rows) or 2px (inputs, buttons). Structure comes from
   1px rules (`--rule`) and 2px heavy rules (`--rule-heavy`), not from boxes with shadows.
3. **Colour only means "a day".** Never use a day colour for UI controls, never invent other accent
   colours. Controls are black (or white in dark mode). Errors are the only other colour (`--danger`).
4. **No helper text by default.** Add a line under a control only when the person cannot act correctly
   without it or would otherwise lose something (warnings, errors, privacy, destructive actions).
   Prefer a placeholder, a better label or a better button name.
5. **Plain words.** Sentence case, no exclamation marks. Never: film stock, roll, exposure, light table,
   print lab, pigment, Color DNA, press, issue, vol., romanticized, magic, studio, ritual, develop,
   seamless, effortless, unleash, elevate. Buttons are verbs.
6. **One primary action per screen** (solid black). Everything else is outlined or a text button.

## Typography

One family: **Archivo** (bundled: `@fontsource-variable/archivo`, width axis 62–125, weight 100–900),
`--font` everywhere. Width is part of the type scale (`font-stretch` percentages):

| Token | Use | Size | `font-stretch` | Weight |
| --- | --- | --- | --- | --- |
| `--type-date` | date numerals (library rows, reader header) | clamp(4.5rem, 3rem + 6vw, 8rem) | font-stretch 62% | 900, line-height .82 |
| `--type-display` | landing headline, screen titles | clamp(2.5rem, 1.6rem + 4vw, 4.75rem) | font-stretch 75% | 800, line-height .92 |
| `--type-title` | memoir titles | clamp(1.75rem, 1.3rem + 1.6vw, 2.5rem) | font-stretch 75% | 800, line-height .98 |
| `--type-caption` | chapter captions | clamp(1.375rem, 1.15rem + .8vw, 1.75rem) | font-stretch 80% | 750, line-height 1.02 |
| body | story body text | 1.0625rem | font-stretch 100% | 400, line-height 1.6 |
| ui | controls, labels | 0.9375rem | font-stretch 100% | 500–650 |
| small | meta, counts | 0.8125rem | font-stretch 100% | 600 |

Condensed widths are only for numerals and headings, never for running text. Meta lines use
`font-variant-numeric: tabular-nums`. Uppercase is allowed only for the reader header's short date
("SAT 14 JUN"), set by CSS `text-transform`, never typed in copy.

## Colour tokens (chrome)

| Token | Light | Dark |
| --- | --- | --- |
| `--paper` (page) | #ffffff | #0e0e0e |
| `--paper-2` (wells, dropzone) | #f2f2f0 | #1a1a1a |
| `--ink` | #0e0e0e | #f4f4f2 |
| `--ink-2` | #3d3d3b | #c9c9c5 |
| `--muted` | #6b6b67 | #9a9a95 |
| `--rule` | rgba(14,14,14,.16) | rgba(244,244,242,.16) |
| `--rule-heavy` | #0e0e0e (2px) | #f4f4f2 (2px) |
| `--focus` | #0e0e0e | #f4f4f2 |
| `--danger` | #c0271b | #ff8a7a |

Day colour variables are set inline per element with `dayColourVars()`: `--day-fill`, `--day-on-fill`,
`--day-ink` (on white), `--day-ink-dark` (on black). Use the `--day-text` helper token, which resolves to
the right one for the colour scheme. Always pair `--day-fill` with `--day-on-fill`. All pass WCAG AA by
construction (tested in `day-colour.test.ts`). Hooks: `useDayColour(assets, preferred)` and
`useDayColours(memoirs)` in `app/src/memoir/ui/useDayColour.ts`.

## Layout

- The first Tab on every screen shows a "Skip to content" link, black on the top left corner. It is out of sight until then.
- Header: 56px, 2px heavy rule underneath. Left: "Memoir" wordmark. Right: "Library", "Settings" (icon on
  mobile), and the primary "New memoir" button.
- Content max widths: 1200px (library), 760px (compose, settings, editor), 960px (reader).
- Gutters 16 / 24 / 32px. Breakpoints 720px and 1024px. Must work at 360px with no horizontal scroll.

## Screens

### Library (`view: archive`) — the day book

Empty (first visit, also the hosted landing page):
- Headline (`--type-display`): "Your days, written down." One sentence below: "Pick 3 to 10 photos
  from one day. Memoir writes the story that goes with them."
- Primary "Choose photos", secondary "See an example", text buttons "Add many days at once" and "Import a .memoir file".
- Below: the example shown as a real diary row (see below), clickable to open it.
- Privacy sentence (`privacyNote` prop), small, muted.

With memoirs: h1 "Library" + count, optional search (6+), then **rows**, newest first, separated by
1px rules with a 2px rule at the top:
- Date block (fixed width ~168px desktop / 104px mobile) filled with `--day-fill`, numerals
  (`--type-date`) and "June, Saturday" in `--day-on-fill`.
- Text column: voice (small, `--day-text`), title (`--type-title`), summary (body, 2 lines max).
- Photo column ≥720px: up to 4 thumbnails in a 2×2 square grid with 2px gaps. Below 720px: a strip of
  up to 4 small square thumbnails under the text.
- Row actions (Play, Delete) as small icon buttons at the row end; visible on hover/focus, always on
  touch. The row opens the memoir.
- Search finds a memoir that holds every word typed, in any order: its title, summary, quote, chapters, note, own words, people, places or
  date ("june 2025", "14 June", "Saturday"). Case and accents do not matter. While filtering, the count reads "3 of 24 memoirs".
- Coming back from a memoir, the Library is as it was left: the same search and filters, the same place, focus on the same row.
- Work that is not saved is named in a bar at the top ("… isn't saved yet.", "Your new memoir isn't finished yet.") with "Go back to it" and
  "Discard". It is there after a crash or a closed tab too (docs/21).
- Deleting asks once ("You can put it back for 30 days"), and the message after it has "Undo".
- When the library spans more than one month, a small month/year label starts each month.

- "Look back" and "Add many days" sit beside Import. With a person or place chosen in the filter, a link leads to that name's page.

### Look back, and a page for each trip, person, place and year (docs/23)

"Look back" lists them as ruled rows with a count of days; "New trip" is there. A page has its kind (small), the name as the headline, one line
("3 days · 24 photos · 1 May 2026 to 3 May 2026"), a strip of the days' colours, who, where and how it felt, then the days as Library rows,
oldest first. "Play" runs one slideshow through all of it and "Make a book" makes one book of it. Only a trip has "Change trip".

### Add many days (`view: catchup`)

One place to drop photos, then a ruled section for each day: its date, "10 of 63 photos", a tick box "Add", and the photos (a black frame means it
goes in). A day already in the library starts unticked and says so. Photos with no date come last, with a day to set. One primary button: "Add 12 days".

### New memoir (`view: compose`)

Steps as ruled sections with big numerals (date style at ~3rem) — "1 Photos", "2 Voice",
"3 Details · optional". As soon as there are photos, a **day colour strip** (the swatches as flat blocks,
8px tall, full width) appears under the photo grid and the step-1 numeral takes `--day-text`: the day's
colour forming is the feedback. Voice options are ruled rows (radio) with the voice name and its sample
sentence. Sticky action bar on mobile; primary "Write my story" / "Add N more photos". Writing state: the
photos in a row, a thin progress bar in `var(--day-text)` (not `--day-fill`, which can lack contrast
against the `--paper-2` track), the stage in words, Cancel.

"Write it myself" (secondary, under the primary) opens the Editor with the photos, one empty chapter each, and the day as the title. It needs one
photo, not three, and no model, connection or daily allowance.

### Reader (`view: reader`)

- A memoir that is only photos so far (no summary, quote or chapter text) shows "Write it myself" and, with three photos or more, "Write my story",
  which opens New memoir filled with it; the story goes into the same memoir. A chapter with no words is its number and its photo, here and in every
  output.

- Toolbar: "← Library", then Play, Edit, Share, Save (primary until saved, then "Saved").
- **Header block** filled with `--day-fill`, text `--day-on-fill`: the date as "SAT 14 JUN" in
  `--type-date`, then title (`--type-title`), meta "5 photos · Romantic", summary.
- "Colour" control: the day's swatches as small square buttons; choosing one sets the memoir's accent
  (`onSelectChromaAccent`). No other look picker.
- Quote: large, font-stretch 80%, 4px left bar in `--day-text`. Note and song: plain ruled rows.
- Voice note: under the own words, a ruled row "Voice note" with its length (tabular numerals) and the browser's own player. Nothing starts it by itself,
  the slideshow included. A sealed memoir shows none of it.
- Chapters on a ruled grid: numeral (date style ~4rem, `--day-text`) + caption (`--type-caption`) +
  body; photo full width under (mobile) or beside (≥1024px, alternating). 1px rule between chapters.
- Footer: the day colour strip.

### Edit, Settings, Share

Same chrome: ruled sections, black controls, condensed headings. Edit fields look like the text they edit
(title in `--type-title`, captions in `--type-caption`). The Edit toolbar is Done, the saved line, outlined
"Undo" and "Redo", a text button "Restore first draft" (the memoir as the editor opened it; it is an undoable
step, so it asks nothing), and the one primary "Save". The history lives in memory for that visit to the
editor only. "Voice note" sits under "In your own words": "Record", then the elapsed time and "Stop", then the length, the player, "Record again" and
"Remove". Recording stops by itself at three minutes; leaving the editor keeps what was recorded. Recording again and removing are undoable edits.
The microphone is asked for only on "Record"; a refusal, no microphone or a browser that cannot record gets one plain sentence. Ctrl or Cmd + Z, Ctrl or Cmd + Shift + Z and Ctrl + Y work outside text fields; inside a field
the browser's own undo is left alone. Ctrl or Cmd + S saves in the Reader and the Editor, in a
field too. Each chapter can be deleted, with its photo; it asks nothing, because Undo brings it back, and the only chapter left has no Delete.
Under each chapter's photo, "Change photo" opens a dialog: turn, shape (whole, square, tall, wide), closer, where the crop sits (sliders, or drag the
photo), or another photo. "Add photos" after the last chapter adds up to ten in all, each with an empty chapter. All of it can be undone.
After a memoir has been saved more than once, "Earlier versions" at the end of the Editor lists what it said before, each opening to its words and small photos, with "Bring back". Share lists formats as ruled rows (name + 2–4 word
description). Settings: ruled sections, privacy sentence, "Recently deleted" (only when there is something in it: the title, the date, "12 days left", "Put back", "Delete now"), delete-all, and a "Remind me to back up" tick box (on by default) for the
Library's backup bars; the low-storage bar is not a reminder and stays. In the Android and iOS apps only, a "Reminder" section with a switch "Remind me to write" and a "Time" field (default 21:00); the only line under them is the one-line error when notifications are not allowed. No streaks, counts or guilt.

## Exports

Exports are the same day book page, flattened: a day-colour header block with the date numerals, then ruled
chapters and the day colour strip. Canvas exports use Archivo (wait for `document.fonts`); the HTML export
uses `'Archivo', 'Arial Narrow', 'Roboto Condensed', system-ui, sans-serif` (no network fonts). Optional
one-line credit "Made with Memoir · memoir.memoir-press.workers.dev".

A day's own words, how it felt, and who and where it was with show in the Reader ("Felt good", "With Maya, Sam", "In Lisbon").
**The poster, carousel images, video and web page leave out people's names**, and any count of them ("With 3 people"); they show the own words, the
feeling and the places. The print view and the Month book list them, and the slideshow, watched on the device, keeps the full line and counts names past
three ("With Mum, Sam, Jo and 4 more"). The web page and print carry the own words in an "In your words" note. There is no setting for this.
(The rule lives in one place, `withoutPeople`. The backup files are full copies, the `memoir.html` inside a `.memoir` file included.)
The slideshow, the carousel and the video end with a card on the day's colour; the poster sets one line in the header and the own words in a ruled block
under the photos. A field with nothing in it takes no room, and a sealed memoir shows none of it (details in docs/20).
**A voice is personal: the voice note is in no export** (poster, carousel, video, web page, print). The `.memoir` file and the library backup keep it.
