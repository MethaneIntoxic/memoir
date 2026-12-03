#!/usr/bin/env node
// Builds one self-contained HTML page from a results file, for blind human scoring.
// For each photo set the voices are shuffled and unlabelled. The person scores each version
// 1 to 5 on four things, then exports the scores as JSON.

import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { FLAG_LABELS, checkMemoir, countFlags, findCrossMemoirRepeats } from './check.mjs'

export const CRITERIA = [
  { key: 'trueToPhotos', label: 'True to the photos' },
  { key: 'specific', label: 'Specific' },
  { key: 'soundsHuman', label: 'Sounds human' },
  { key: 'matchesVoice', label: 'Matches the voice', needsVoice: true },
]

const VOICE_DESCRIPTIONS = {
  romantic: 'Warm, affectionate and personal. Concrete and sweet, never cheesy.',
  playful: 'Casual, witty and light. Notices funny little details.',
  diary: 'Honest, conversational, first person. Plain and grounded.',
  editorial: 'Clean, sharp and observant. Concise, without fluff.',
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/* ------------------------------------------------------------------ helpers */

export function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/`/g, '&#96;')
}

// For JSON placed inside a <script> block: no sequence in it can close the block.
function jsonForScript(value) {
  return JSON.stringify(value)
    .replace(/</g, String.raw`\u003c`)
    .replace(/>/g, String.raw`\u003e`)
    .replace(/&/g, String.raw`\u0026`)
    .replaceAll(String.fromCharCode(0x2028), String.raw`\u2028`)
    .replaceAll(String.fromCharCode(0x2029), String.raw`\u2029`)
}

function mulberry32(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

/** A copy of items in a repeatable random order for a given integer seed. */
export function shuffle(items, seed) {
  const random = mulberry32(seed)
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1))
    ;[copy[index], copy[other]] = [copy[other], copy[index]]
  }
  return copy
}

/**
 * Average scores by voice. entries: [{ voice, scores: { [key]: 1-5 | null } }].
 * This function is also copied into the page as source, so it must use nothing outside itself.
 */
export function summarizeScores(entries, keys) {
  const byVoice = {}
  for (const entry of entries) {
    const bucket = byVoice[entry.voice] || (byVoice[entry.voice] = { count: 0, totals: {}, counts: {} })
    bucket.count += 1
    for (const key of keys) {
      const value = entry.scores ? entry.scores[key] : null
      if (typeof value === 'number' && value >= 1 && value <= 5) {
        bucket.totals[key] = (bucket.totals[key] || 0) + value
        bucket.counts[key] = (bucket.counts[key] || 0) + 1
      }
    }
  }
  const summary = {}
  for (const voice of Object.keys(byVoice)) {
    const averages = {}
    for (const key of keys) {
      const n = byVoice[voice].counts[key] || 0
      averages[key] = n ? Math.round((byVoice[voice].totals[key] / n) * 100) / 100 : null
    }
    summary[voice] = { memoirs: byVoice[voice].count, averages }
  }
  return summary
}

const SAFE_DATA_URL = /^data:image\/(?:jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/

/** Reads each result's photos from disk into data URLs: { [set]: { [file]: dataUrl } }. */
export async function loadPhotoUrls(results, photosDir) {
  const out = {}
  if (!photosDir || !results?.sets) return out
  const root = path.resolve(photosDir)
  const types = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif' }
  for (const [setName, set] of Object.entries(results.sets)) {
    for (const photo of Array.isArray(set?.photos) ? set.photos : []) {
      const file = path.resolve(root, setName, String(photo.file))
      if (!file.startsWith(root + path.sep)) continue
      const type = types[path.extname(file).toLowerCase()]
      if (!type) continue
      try {
        const bytes = await readFile(file)
        ;(out[setName] ||= {})[photo.file] = `data:${type};base64,${bytes.toString('base64')}`
      } catch {
        // A missing photo only leaves a placeholder in the page.
      }
    }
  }
  return out
}

/* -------------------------------------------------------------------- build */

function renderFlags(flags) {
  if (flags.length === 0) {
    return '<details class="checks"><summary>Automatic checks: nothing flagged</summary></details>'
  }
  const items = flags
    .map(
      (flag) =>
        `<li><strong>${escapeHtml(FLAG_LABELS[flag.code] || flag.code)}</strong>, ${escapeHtml(flag.where)}: ${escapeHtml(flag.detail)}</li>`,
    )
    .join('')
  return `<details class="checks"><summary>Automatic checks: ${flags.length} to look at</summary><ul>${items}</ul></details>`
}

function renderScoring(id) {
  return CRITERIA.map((criterion) => {
    const radios = [1, 2, 3, 4, 5]
      .map(
        (score) =>
          `<label class="pick"><input type="radio" name="${id}-${criterion.key}" value="${score}" data-id="${id}" data-key="${criterion.key}"${criterion.needsVoice ? ' disabled' : ''}><span>${score}</span></label>`,
      )
      .join('')
    const extra = criterion.needsVoice ? '<span class="hint" data-hint="voice">Show the voice to score this.</span>' : ''
    return `<fieldset data-criterion="${criterion.key}"><legend>${escapeHtml(criterion.label)}</legend><div class="picks">${radios}</div>${extra}</fieldset>`
  }).join('')
}

function renderCandidate(candidate, label) {
  const { id, entry, flags } = candidate
  const draft = entry.draft || {}
  const sections = Array.isArray(draft.sections) ? draft.sections : []
  const story = sections
    .map(
      (section, index) =>
        `<div class="section"><p class="num">Photo ${index + 1}</p><h4>${escapeHtml(section?.caption)}</h4><p>${escapeHtml(section?.body)}</p></div>`,
    )
    .join('')
  const notAi = entry.aiWritten === false
    ? '<p class="warn">Not written by the AI. A fallback or template wrote this.</p>'
    : ''
  return `<article class="candidate" data-id="${id}">
<h3>Version ${escapeHtml(label)}</h3>
${notAi}
<div class="story">
<h4 class="title">${escapeHtml(draft.title)}</h4>
<p class="summary">${escapeHtml(draft.summary)}</p>
<p class="quote">${escapeHtml(draft.quote)}</p>
${story}
</div>
<div class="scoring">${renderScoring(id)}
<p class="voice-row"><button type="button" class="reveal" data-id="${id}">Show voice</button> <span class="voice" data-voice-for="${id}" hidden></span></p>
</div>
${renderFlags(flags)}
</article>`
}

const STYLE = `
:root{--paper:#fff;--paper-2:#f2f2f0;--ink:#0e0e0e;--ink-2:#3d3d3b;--muted:#6b6b67;--rule:rgba(14,14,14,.16);--danger:#c0271b}
@media (prefers-color-scheme:dark){:root{--paper:#0e0e0e;--paper-2:#1a1a1a;--ink:#f4f4f2;--ink-2:#c9c9c5;--muted:#9a9a95;--rule:rgba(244,244,242,.16);--danger:#ff8a7a}}
*{box-sizing:border-box}
body{margin:0;background:var(--paper);color:var(--ink);font:16px/1.55 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}
header.top{position:sticky;top:0;z-index:2;background:var(--paper);border-bottom:2px solid var(--ink);padding:12px 16px;display:flex;gap:16px;align-items:center;flex-wrap:wrap}
header.top h1{margin:0;font-size:1.25rem;font-weight:800;flex:1 1 auto}
#progress{font-variant-numeric:tabular-nums;color:var(--ink-2);font-size:.875rem;font-weight:600}
button{font:inherit;font-weight:600;background:var(--paper);color:var(--ink);border:1px solid var(--ink);border-radius:2px;padding:6px 12px;cursor:pointer}
button.primary{background:var(--ink);color:var(--paper)}
button:focus-visible,summary:focus-visible{outline:3px solid var(--ink);outline-offset:2px}
main{padding:0 16px 64px;max-width:1500px;margin:0 auto}
.set{border-top:2px solid var(--ink);margin-top:32px;padding-top:16px}
.set>h2{margin:0 0 4px;font-size:1.5rem}
.note{color:var(--ink-2);margin:4px 0 12px;max-width:70ch}
.photos{display:flex;gap:8px;flex-wrap:wrap;margin:12px 0 20px}
.photos figure{margin:0;width:180px}
.photos img{display:block;width:100%;height:auto;border-radius:0}
.photos figcaption,.missing{font-size:.8125rem;font-weight:600;color:var(--muted);font-variant-numeric:tabular-nums}
.missing{border:1px dashed var(--rule);padding:24px 8px}
.candidates{display:grid;grid-template-columns:repeat(auto-fit,minmax(280px,1fr));gap:16px;align-items:start}
.candidate{border:1px solid var(--rule);padding:16px;min-width:0}
.candidate h3{margin:0 0 8px;font-size:.8125rem;font-weight:700;color:var(--muted);letter-spacing:.04em;text-transform:uppercase}
.warn{color:var(--danger);font-weight:600;margin:0 0 8px;font-size:.875rem}
.story .title{margin:0 0 4px;font-size:1.375rem;line-height:1.15}
.story .summary{margin:0 0 8px}
.story .quote{margin:0 0 12px;color:var(--ink-2);font-style:italic}
.section{border-top:1px solid var(--rule);padding:8px 0}
.section h4{margin:0 0 2px;font-size:1rem}
.section p{margin:0}
.section .num{font-size:.75rem;font-weight:700;color:var(--muted);margin-bottom:2px}
.scoring{border-top:2px solid var(--ink);margin-top:12px;padding-top:8px}
fieldset{border:0;padding:0;margin:0 0 8px}
legend{font-size:.875rem;font-weight:650;padding:0}
.picks{display:flex;gap:4px;margin-top:2px}
.pick{position:relative}
.pick input{position:absolute;opacity:0;inset:0;width:100%;height:100%;margin:0;cursor:pointer}
.pick span{display:inline-block;min-width:40px;text-align:center;padding:6px 0;border:1px solid var(--ink);border-radius:2px;font-variant-numeric:tabular-nums}
.pick input:checked+span{background:var(--ink);color:var(--paper)}
.pick input:focus-visible+span{outline:3px solid var(--ink);outline-offset:2px}
.pick input:disabled+span{border-color:var(--rule);color:var(--muted)}
.hint{font-size:.8125rem;color:var(--muted)}
.voice-row{margin:8px 0 0}
.voice{font-weight:650}
.checks{margin-top:12px;font-size:.875rem;color:var(--ink-2)}
.checks ul{margin:6px 0 0;padding-left:20px}
.totals{margin-top:48px;border-top:2px solid var(--ink);padding-top:12px}
.totals table{border-collapse:collapse;font-size:.875rem;font-variant-numeric:tabular-nums}
.totals th,.totals td{border-bottom:1px solid var(--rule);padding:4px 12px 4px 0;text-align:left}
#export-box{width:100%;min-height:180px;font:12px/1.4 ui-monospace,Consolas,monospace;background:var(--paper-2);color:var(--ink);border:1px solid var(--rule);margin-top:12px}
`

// Runs in the page. summarizeScores is spliced in above it.
const PAGE_SCRIPT = `
(function () {
  var DATA = JSON.parse(document.getElementById('eval-data').textContent);
  var STORAGE_KEY = 'writing-eval-scores-' + DATA.seed + '-' + DATA.createdAt;
  var scores = {};
  try { scores = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {}; } catch (e) { scores = {}; }
  var revealed = {};
  try { revealed = JSON.parse(localStorage.getItem(STORAGE_KEY + '-revealed') || '{}') || {}; } catch (e) { revealed = {}; }

  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(scores));
      localStorage.setItem(STORAGE_KEY + '-revealed', JSON.stringify(revealed));
    } catch (e) { /* storage can be blocked; scores still work for this visit */ }
  }
  function isComplete(id) {
    var s = scores[id] || {};
    return DATA.criteria.every(function (key) { return typeof s[key] === 'number'; });
  }
  function updateProgress() {
    var done = DATA.candidates.filter(function (c) { return isComplete(c.id); }).length;
    document.getElementById('progress').textContent = done + ' of ' + DATA.candidates.length + ' scored';
  }
  function reveal(id) {
    var candidate = DATA.candidates.filter(function (c) { return c.id === id; })[0];
    if (!candidate) return;
    revealed[id] = true;
    var label = document.querySelector('[data-voice-for="' + id + '"]');
    label.textContent = candidate.voice + '. ' + (DATA.voiceDescriptions[candidate.voice] || '');
    label.hidden = false;
    var card = document.querySelector('.candidate[data-id="' + id + '"]');
    card.querySelectorAll('input[data-key="matchesVoice"]').forEach(function (input) { input.disabled = false; });
    var hint = card.querySelector('[data-hint="voice"]');
    if (hint) hint.hidden = true;
    var button = card.querySelector('.reveal');
    button.disabled = true;
  }

  document.querySelectorAll('input[type=radio][data-id]').forEach(function (input) {
    var id = input.getAttribute('data-id');
    var key = input.getAttribute('data-key');
    if (scores[id] && scores[id][key] === Number(input.value)) input.checked = true;
    input.addEventListener('change', function () {
      scores[id] = scores[id] || {};
      scores[id][key] = Number(input.value);
      save();
      updateProgress();
    });
  });
  document.querySelectorAll('.reveal').forEach(function (button) {
    var id = button.getAttribute('data-id');
    if (revealed[id]) reveal(id);
    button.addEventListener('click', function () { reveal(id); save(); });
  });

  function buildExport() {
    var rows = [];
    DATA.candidates.forEach(function (c) {
      var s = scores[c.id] || {};
      var row = { set: c.set, voice: c.voice, scores: {} };
      var any = false;
      DATA.criteria.forEach(function (key) {
        row.scores[key] = typeof s[key] === 'number' ? s[key] : null;
        if (row.scores[key] !== null) any = true;
      });
      if (any) rows.push(row);
    });
    return {
      version: 1,
      exportedAt: new Date().toISOString(),
      resultsCreatedAt: DATA.createdAt,
      seed: DATA.seed,
      scores: rows,
      byVoice: summarizeScores(rows, DATA.criteria)
    };
  }
  document.getElementById('export').addEventListener('click', function () {
    var text = JSON.stringify(buildExport(), null, 2);
    var box = document.getElementById('export-box');
    box.hidden = false;
    box.value = text;
    try {
      var url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      var link = document.createElement('a');
      link.href = url;
      link.download = 'writing-eval-scores.json';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    } catch (e) { /* the text box above still holds the scores */ }
  });
  updateProgress();
})();
`

/**
 * Builds the whole page.
 * results: a results file (see run.mjs). options: { photoUrls, seed }.
 * photoUrls: { [set]: { [file]: dataUrl } }. seed: integer for a repeatable shuffle.
 */
export function buildReport(results, { photoUrls = {}, seed = Math.floor(Math.random() * 2 ** 31) } = {}) {
  const all = Array.isArray(results?.results) ? results.results : []
  const ok = all.filter((entry) => entry && entry.status === 'ok' && entry.draft)
  const setNames = Object.keys(results?.sets || {})
    .filter((name) => ok.some((entry) => entry.set === name))
    .sort(collator.compare)

  const cross = findCrossMemoirRepeats(ok.map((entry) => ({ id: `${entry.set}\u0000${entry.voice}`, draft: entry.draft })))

  const candidates = []
  const flagsByVoice = {}
  let counter = 0

  const setHtml = setNames.map((name, setIndex) => {
    const meta = results.sets[name] || {}
    const photos = Array.isArray(meta.photos) ? meta.photos : []
    const entries = shuffle(ok.filter((entry) => entry.set === name), seed + setIndex * 7919)

    const figures = photos
      .map((photo, index) => {
        const url = photoUrls?.[name]?.[photo.file]
        const image = typeof url === 'string' && SAFE_DATA_URL.test(url)
          ? `<img src="${escapeHtml(url)}" alt="Photo ${index + 1}">`
          : '<div class="missing">Photo file not found</div>'
        return `<figure>${image}<figcaption>Photo ${index + 1}</figcaption></figure>`
      })
      .join('')

    const cards = entries.map((entry, position) => {
      const id = `c${counter++}`
      const { flags } = checkMemoir(entry.draft, { note: meta.note || '', photos, aiWritten: entry.aiWritten !== false })
      for (const repeat of cross[`${entry.set}\u0000${entry.voice}`] || []) {
        flags.push({
          code: 'repeated-opening',
          where: 'across memoirs',
          detail: `"${repeat.opening}" is also used in ${repeat.count - 1} other memoirs`,
        })
      }
      ;(flagsByVoice[entry.voice] ||= []).push(flags)
      candidates.push({ id, set: name, voice: entry.voice })
      return renderCandidate({ id, entry, flags }, String.fromCharCode(65 + (position % 26)))
    })

    const note = meta.note
      ? `<p class="note"><strong>Note:</strong> ${escapeHtml(meta.note)}</p>`
      : '<p class="note">No note.</p>'
    return `<section class="set"><h2>${escapeHtml(name)}</h2>${note}<div class="photos">${figures}</div><div class="candidates">${cards.join('\n')}</div></section>`
  })

  const totalsRows = Object.keys(flagsByVoice)
    .sort(collator.compare)
    .map((voice) => {
      const lists = flagsByVoice[voice]
      const counts = countFlags(lists)
      const detail = Object.keys(counts)
        .sort()
        .map((code) => `${escapeHtml(FLAG_LABELS[code] || code)}: ${counts[code]}`)
        .join('; ')
      return `<tr><td>${escapeHtml(voice)}</td><td>${lists.length}</td><td>${lists.reduce((sum, flags) => sum + flags.length, 0)}</td><td>${detail || 'none'}</td></tr>`
    })
    .join('')

  const data = {
    seed,
    createdAt: results?.createdAt ?? '',
    criteria: CRITERIA.map((criterion) => criterion.key),
    voiceDescriptions: VOICE_DESCRIPTIONS,
    candidates,
  }

  const hosted = results?.hosted ? 'Hosted service' : 'Local service'
  const empty = setHtml.length === 0
    ? '<p class="note">No written memoirs in this results file yet. Run run.mjs first.</p>'
    : ''

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Writing check</title>
<style>${STYLE}</style>
</head>
<body>
<header class="top">
<h1>Writing check</h1>
<span id="progress" role="status">0 of ${candidates.length} scored</span>
<button type="button" id="export" class="primary">Export scores</button>
</header>
<main>
<p class="note">${escapeHtml(hosted)}: ${escapeHtml(results?.base ?? '')}. Score each version from 1 (poor) to 5 (excellent). The voices are shuffled and hidden. Show the voice to score how well it matches.</p>
${empty}
${setHtml.join('\n')}
<textarea id="export-box" readonly hidden aria-label="Exported scores"></textarea>
<section class="totals">
<details><summary>Automatic check totals by voice (this shows the voices)</summary>
<table><thead><tr><th>Voice</th><th>Memoirs</th><th>Flags</th><th>Which</th></tr></thead><tbody>${totalsRows}</tbody></table>
</details>
</section>
</main>
<script type="application/json" id="eval-data">${jsonForScript(data)}</script>
<script>
${summarizeScores.toString()}
${PAGE_SCRIPT}
</script>
</body>
</html>
`
}

/* ---------------------------------------------------------------------- cli */

const HELP = `Usage: node tools/writing-eval/report.mjs <results.json> [options]

  --out <file>     where to write the page (default: next to the results, .html)
  --photos <dir>   the photo folder (default: the one the run used)
  --seed <number>  shuffle seed, to get the same order again

The page embeds the photos. Keep it out of git and do not share it.`

export async function main(argv, { log = console.log, errorLog = console.error } = {}) {
  const args = { file: null, out: null, photos: null, seed: undefined, help: false }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value.`)
      index += 1
      return next
    }
    try {
      if (arg === '--help' || arg === '-h') args.help = true
      else if (arg === '--out') args.out = path.resolve(value())
      else if (arg === '--photos') args.photos = path.resolve(value())
      else if (arg === '--seed') {
        const seed = Number(value())
        if (!Number.isInteger(seed)) throw new Error('--seed must be a whole number.')
        args.seed = seed
      } else if (arg.startsWith('-')) throw new Error(`Unknown option "${arg}".`)
      else if (args.file === null) args.file = arg
      else throw new Error(`Unexpected extra argument "${arg}".`)
    } catch (error) {
      errorLog(error.message)
      errorLog(HELP)
      return 2
    }
  }
  if (args.help || !args.file) {
    log(HELP)
    return args.help ? 0 : 2
  }

  let results
  try {
    results = JSON.parse(await readFile(args.file, 'utf8'))
  } catch {
    errorLog(`Cannot read "${args.file}" as JSON. Run run.mjs first.`)
    return 1
  }
  if (!results || !Array.isArray(results.results)) {
    errorLog(`"${args.file}" is not a writing-eval results file.`)
    return 1
  }

  const photoUrls = await loadPhotoUrls(results, args.photos ?? results.photosDir)
  const html = buildReport(results, { photoUrls, seed: args.seed })
  const out = args.out ?? args.file.replace(/\.json$/i, '') + '.html'
  await writeFile(out, html, 'utf8')
  log(`Wrote ${out}`)
  log('Open it in a browser. It contains your photos, so keep it out of git.')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code
  })
}
