# Memoir interface design

This is the source of truth for how Memoir looks, reads and behaves. Read it before
changing any screen. When this document and older docs (`05-ux-content-and-editor.md`,
`design-qa.md`) disagree, this one wins.

## What Memoir is for

A person picks 3–10 photos from one day. Memoir writes a short story about that day — a
title, a one-line summary, a pull quote, and a caption plus a few sentences for each photo —
in a voice they choose. They read it, fix anything, and keep it: as images to post, a video,
a printable page, a small web page, or a backup file.

Every element on screen must help with one of those four jobs: **choose photos, get a
story, read and fix it, keep or share it.** If a control or label doesn't help with one
of those, it doesn't belong.

## Principles

1. **The photos and the words are the product. The interface is the binding.**
   Chrome is quiet, neutral and consistent. The memoir itself gets the expressive type,
   the big photos and the colour.
2. **Say what it does, in plain words.** No costume vocabulary. Not "film stock", "roll",
   "exposure", "light table", "print lab", "order slip", "pigment strip", "Color DNA",
   "rebate", "safelight", "press", "issue", "vol.". Say "photos", "story", "look",
   "share", "save".
3. **One primary action per screen.** It's the only solid dark button in view.
   Everything else is secondary (outlined) or a quiet text button.
4. **Show, don't decorate.** No fake photos, sprocket holes, hex codes, numbered
   "01/02/03" rows, all-caps monospace labels, stamp shadows or decorative badges.
5. **Ask for decisions when they can be judged.** Choose a look while looking at the
   memoir (reader), not before it exists (compose).
6. **Be honest about privacy and AI.** State plainly where photos go for the current
   runtime. Never claim more than the code does.

## Voice and copy

- Sentence case everywhere (buttons, headings, labels). No ALL CAPS text, no letter-spaced
  mono labels.
- Short, warm, specific. Second person. No exclamation marks, no "magic", "romanticized",
  "unleash", "elevate", "seamless", "effortless".
- Buttons are verbs: "Choose photos", "Write my story", "Save", "Share", "Edit",
  "Play", "Rewrite".
- Errors say what happened and what to do next, in one sentence.
- No helper text by default. Add a line under a control only when the person cannot act correctly
  without it, or would otherwise lose something (warnings, errors, privacy, destructive actions).
  Prefer a placeholder, a better label or a better button name over an explanation.

## Typography

| Role | Family | Use |
| --- | --- | --- |
| `--font-story` | `'Newsreader Variable'`, then Iowan Old Style / Georgia / serif | Everything the memoir *says*: titles, summaries, captions, body, quotes, the wordmark, page headings. |
| `--font-ui` | system UI stack | Every control, label, hint, nav item, toast, dialog body. |

There is no monospace in the UI (except the debug panel).

Scale (use the tokens, don't invent sizes):

- `--text-xs` 12px — counts, tiny meta
- `--text-sm` 13.5px — hints, secondary meta, button text in compact buttons
- `--text-md` 15px — UI body, button text, inputs
- `--text-lg` 18px — story body text (`--font-story`), lead paragraphs
- `--text-xl` 22px — section headings, chapter captions
- `--text-2xl` 30px — screen titles
- `--text-3xl` clamp(2.25rem, 1.6rem + 3vw, 3.75rem) — memoir title, landing headline

Labels above groups: `.label` — 13px, `--font-ui`, weight 600, `--muted` colour, sentence case.

## Colour

App chrome uses tokens on `:root`, with a dark variant under `prefers-color-scheme: dark`.

| Token | Light | Dark | Use |
| --- | --- | --- | --- |
| `--bg` | #f5f2ec | #151412 | page background |
| `--surface` | #fffdf9 | #1d1c19 | cards, inputs, dialogs |
| `--surface-sunk` | #ece8e0 | #121110 | wells, dropzone, photo placeholders |
| `--ink` | #1b1c22 | #ecebf0 | primary text (blue-black ink) |
| `--ink-2` | #45413b | #c9c3b8 | secondary text |
| `--muted` | #6f695f | #9a9387 | hints, meta |
| `--line` | rgba(28,26,23,.12) | rgba(237,232,223,.12) | hairlines, borders |
| `--line-strong` | rgba(28,26,23,.24) | rgba(237,232,223,.26) | input borders, outlined buttons |
| `--accent` | #2b4a96 | #9fb5ff | fountain-pen ink: selection, focus ring, links, italic emphasis |
| `--brand` | #233d82 | #4d6cd0 | primary button fill (`--on-brand` text) |
| `--accent-soft` | rgba(166,69,44,.10) | rgba(224,138,109,.14) | selected backgrounds |
| `--on-ink` | #fffdf9 | #151412 | text on `--ink` fills |
| `--danger` | #a3261b | #f08a7e | destructive text/borders |

Identity: Memoir writes your day down, so its colour is fountain-pen ink (blue-black) on warm paper.
Rules: the accent is never a large fill. Primary buttons are `--brand` filled. Selected
options get an `--accent` border + `--accent-soft` background + a check.

### Memoir looks (themes)

A look is a property of a memoir, not of the app. It is applied only to the memoir page
(reader, and exports), by putting `theme-<value>` on the `.memoir-page` element. The look
classes redefine `--page-bg`, `--page-ink`, `--page-ink-2`, `--page-muted`, `--page-line`,
`--page-accent` inside that element. Everything rendered inside the page uses only the
`--page-*` tokens.

| Value (stored, do not rename) | Label | Hint |
| --- | --- | --- |
| `soft-archive` | Paper | Warm white, blue-black ink accent |
| `noir-journal` | Night | Dark page, cream ink |
| `film-notes` | Blueprint | Pale blue, navy ink |
| `photo-chroma` | From your photos | Colours taken from this memoir |

`photo-chroma` sets the `--page-*` tokens inline from `buildPageChromaVars()` in
`app/src/memoir/ui/looks.ts`. That file also exports `LOOK_OPTIONS` — use it; don't
redefine the list.

## Shape, space, depth

- Spacing scale: 4, 8, 12, 16, 24, 32, 48, 64, 96 (`--space-1` … `--space-9`).
- Radius: `--radius-sm` 6px (chips, small buttons), `--radius-md` 10px (buttons, inputs,
  cards), `--radius-lg` 16px (dialogs, big panels). Photos use `--radius-photo` 3px —
  they're prints, not app tiles.
- Borders are 1px `--line`. No borders thicker than 1.5px except focus rings.
- Depth: only two shadows. `--shadow-print` on photos (a print lying on paper) and
  `--shadow-pop` on dialogs, menus, toasts. No offset "stamp" shadows.
- Focus: `outline: 2px solid var(--accent); outline-offset: 2px` on `:focus-visible`.
- Touch targets ≥ 44px tall on mobile.
- Motion: 160–240ms, `--ease` (cubic-bezier(.2,.7,.2,1)). Respect reduced motion.

## Layout

- Header: 64px (56px mobile), sticky, `--bg` with a bottom hairline when scrolled.
  Left: wordmark "Memoir" (→ Library). Right: "Library", "Settings", and a primary
  "New memoir" button. On < 720px: wordmark, settings icon button, "New" button.
  There is no bottom navigation bar and no status strip.
- Content widths: `--w-wide` 1120px (library), `--w-read` 760px (reader text column,
  compose, settings), `--w-page` 960px (reader page). Side gutter 16px mobile, 24px tablet,
  32px desktop.
- Breakpoints: 720px (tablet), 1024px (desktop).

## Shared building blocks (in `styles/primitives.css`)

- Buttons: `.btn` + one of `.btn-primary`, `.btn-secondary`, `.btn-quiet`, `.btn-danger`.
  Size modifier `.btn-sm`. Icon-only: `.icon-btn` (40×40, 44×44 on touch). Icons are 18px
  and come before the text. Disabled = 45% opacity, no pointer.
- File inputs wrapped in a `label.btn` use class `.file-btn` (input visually hidden).
- Fields: `.field` wraps `.field-label`, the control, and an optional `.field-hint`.
  Controls `.input`, `.textarea`.
- Choice cards (radio-like): `.choice` with `[aria-checked=true]` or `.is-selected`.
- Segmented control: `.segmented` > `button[aria-pressed]`.
- Dialog: `.dialog-backdrop` > `.dialog` (+ `.dialog-header`, `.dialog-title`,
  `.dialog-body`, `.dialog-footer`), close button `.dialog-close`.
- Toast: `.toast` (already wired in App).
- `.label`, `.hint`, `.sr-only`, `.stack`, `.row`, `.spacer`.
- `.photo` — img treatment for prints (radius-photo + shadow-print, object-fit cover).

## Screens

### Library (`view: archive`)

Empty (also the first thing visitors to the hosted site see — it must explain the app):

- Headline (story font, `--text-3xl`): "A day of photos, written down."
- Lead (≤ 2 lines): "Pick 3 to 10 photos from one day. Memoir writes a short story to go
  with them, in the voice you choose. Change anything, then keep it or share it."
- Primary: "Choose photos" (starts New memoir). Secondary: "See an example" (sample).
  Quiet: "Import a .memoir file".
- A preview of a real memoir page built from the sample (photo + title + first caption),
  clickable → opens the example. No fake film strip.
- Three short steps: 1 Choose photos · 2 Pick a voice · 3 Read, fix, share — one sentence each.
- Privacy line: the single sentence from `describePrivacyNote()` (app/src/memoir/privacy.ts),
  derived from the real runtime and API host: hosted (sent once, not stored), on-device, a local
  AI server on this computer, or "Your photos are sent to {host}". Never claim more than that.

With memoirs:

- Title "Library", count ("4 memoirs, saved in this browser" / "on this device").
- Search input only when there are 6+ memoirs. No tone filter chips.
- Grid of cards (1 col < 520px, 2 cols < 1024px, 3 cols ≥ 1024px). Card = cover photo
  (4:5, `.photo`), title (story font), meta "Mar 4, 2026 · 6 photos". Whole card opens it.
  A small overflow area with "Play" and "Delete" icon buttons (labelled).
- Header actions: "Import" (secondary). Clearing everything lives in Settings only.

### New memoir (`view: compose`)

One column (`--w-read`), three numbered steps, then a sticky action bar.

1. **Photos** — "The order here is the order of the story." Dropzone when empty (click,
   drop or paste). Then a grid of thumbnails (3 cols mobile, 5 desktop) with their
   number, drag to reorder, plus arrow/remove buttons on hover/focus (always visible on
   touch). Count "4 of 10". "Add more" tile at the end while under 10.
2. **Voice** — four choice cards, each with the voice name and a one-line *sample
   sentence* in the story font so people hear the difference:
   Romantic — "The light went gold, and so did everything else."
   Playful — "Two coffees, one wrong turn, zero regrets."
   Diary — "I didn't take many pictures, but I want to remember this."
   Editorial — "A city, an afternoon, and the quiet between trains."
3. **Details** (optional) — textarea "Anything the photos don't show?" hint "Names,
   places, what happened in between. The story will use it." Then a disclosure
   "Add a song (optional)" containing the song link/title input and "Attach audio file".

Action bar (sticky bottom on mobile, end of column on desktop): primary button —
"Add 3 photos to start" / "Add 1 more photo" / "Write my story", plus a one-line runtime
note when relevant (e.g. "Writing offline — you'll get a simpler draft."). While writing,
the steps are replaced by a progress view: the photos in order, a progress bar, the stage
in plain words ("Looking at your photos", "Writing your story", "Almost done"), Cancel.

No look/theme picker and no colour swatches on this screen.

### Reader (`view: reader`)

- Toolbar (sticky under header): "← Library" quiet button. Right side: "Play" (cinema),
  "Edit", "Share", and "Save" — Save is primary while unsaved, becomes a quiet "Saved"
  with a check once saved. On mobile icons + short labels, Share/Save keep text.
- "Look" control: a compact segmented/swatch row above the page ("Look: Paper · Night ·
  Blueprint · From your photos"). When "From your photos" is active, show up to 5 small
  round swatches to choose the accent (no hex text; aria-label "Use this colour").
- The page (`.memoir-page.theme-*`): date · photo count meta, title, summary, pull quote,
  "Your note" if present, soundtrack row if present. Then chapters **in a vertical
  column** — each chapter: photo (full column width, natural aspect up to 4:5 crop),
  number + caption (story font `--text-xl`), body (story font `--text-lg`). On ≥ 1024px
  alternate photo/text side by side. End with a small closing ornament and the date.
- No flip cards, no darkroom mode, no hex chips, no ambient colour wash.
- Cinema (`CinemaPlayer`) stays as the "Play" full-screen slideshow.

### Edit (`view: editor`)

Same column as the reader, but fields are editable in place and look like the text they
edit (title input in story font at title size, etc.). Toolbar: "Done" (back to reader),
unsaved indicator, primary "Save". Each chapter: photo thumbnail, caption input, body
textarea, a "Rewrite" quiet button under each field (wand icon; "Rewriting…" while busy),
and "Move up"/"Move down" icon buttons. A "Details" section at the end: your note,
song. Debug panel only when debug UI is enabled.

### Share (`ShareExportDialog`)

Title "Share or keep" + memoir title as subtitle. Two groups:

- **Post it** — "Carousel images" (one 4:5 image per photo, for Instagram/TikTok),
  "Video" (slideshow with your song, 4:5), "Poster" (all photos on one 4:5 image).
- **Keep it** — "Web page" (one .html file that opens in any browser), "Print or PDF",
  "Backup file" (.memoir — open it again in Memoir later).

Each row: 20px icon, name, one-line plain description, chevron/progress. Footer
checkbox: "Add a small 'Made with Memoir' line to images". Preview tray after rendering
keeps its behaviour, with plain copy.

### Settings (`view: settings`)

Sections, each a simple list:

- **How stories are written** — plain status sentence + dot (ready/checking/unavailable),
  "Check again". One honest privacy sentence for the runtime.
- **Library** — "N memoirs saved in this browser/on this device", "Import a .memoir
  file", "Open the example".
- **Danger zone** — "Delete all memoirs" (danger, confirmation dialog).
- Debug-only: diagnostics export.

No avatar, no profile, no theme picker.
