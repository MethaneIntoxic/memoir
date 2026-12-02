# Writing eval

Checks how well Memoir writes. It runs photo sets through all four voices, saves the raw results, flags
things for a person to look at, and builds one page for blind scoring. It does not change any prompt.
Prompts change only with before and after results from this kit.

Photos and results stay out of git. This folder has its own `.gitignore` for `photos/` and `results/`.
Do not use photos of real people you do not have permission to use. There are no sample photos here.

## Run it

1. Make a folder of photo sets, one subfolder per set. Each has images and an optional `note.txt`.
   Resize photos to about 960 pixels on the long side first. Any image over 2.5 MB as a data URL is refused.

   ```
   tools/writing-eval/photos/
     beach-day/   1.jpg 2.jpg 3.jpg note.txt
     market/      a.jpg b.jpg
   ```

2. Start the app server (`npm run dev:server`), then run:

   ```
   node tools/writing-eval/run.mjs tools/writing-eval/photos
   ```

   Results go to `tools/writing-eval/results/results.json`. Run the same command again to resume.
   Use `--voices diary,playful` for fewer voices, `--out file.json` to keep runs apart, `--dry-run` to
   check the photos and see the plan without calling anything.

3. Build the scoring page and open it:

   ```
   node tools/writing-eval/report.mjs tools/writing-eval/results/results.json
   ```

   Score each version 1 to 5 for true to the photos, specific, sounds human and matches the voice.
   Voices are shuffled and hidden. Use Show voice to reveal one, which unlocks the voice score.
   Export scores saves a JSON file. The page embeds your photos, so keep it out of git.

## Local and hosted

The default base is `http://localhost:8787`. Any other base needs `--allow-hosted`. It then prints the
call count and a rough neuron estimate before the first call. The hosted service has a daily budget and
per-person limits, so a hosted run may stop early with a 429. It saves what it has and tells you when
to run it again.

A memoir written by a fallback or template backend is marked as not AI-written in the results and on the
page. Do not score those as AI writing.

## What the automatic checks do

`check.mjs` flags things to look at. It does not judge quality, and no flags does not mean good.

- Names or places in the text that are not in the note (a capital in mid-sentence; title-case titles are skipped).
- Stock phrases and clichés, including the ones the prompt forbids.
- Repeated openings, within a memoir and across memoirs.
- Note barely used.
- Wrong section count, a section tied to the wrong photo, duplicate captions, near-duplicate sections.
- Length outside the range the prompt asks for.

A person still has to check that each caption fits its photo.

## Tests

```
node --test tests/writing-eval.test.mjs
```

The tests use a fake server on a local port and never call a hosted service.
