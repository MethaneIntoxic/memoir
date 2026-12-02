// Automatic checks for one written memoir.
//
// These are pure functions. They flag things for a person to look at. They do not
// judge quality, and a memoir with no flags is not a good memoir.
//
// A memoir draft looks like: { title, summary, quote, sections: [{ id, assetId, caption, body }] }

export const FLAG_LABELS = {
  'not-ai-written': 'Not written by the AI',
  'invalid-draft': 'Draft is missing parts',
  'banned-phrase': 'Cliche or banned phrase',
  'possible-invented-name': 'Name or place not in the note',
  'repeated-opening': 'Repeated opening',
  'note-ignored': 'Note barely used',
  'section-count': 'Wrong number of sections',
  'asset-mismatch': 'Section tied to the wrong photo',
  'duplicate-caption': 'Duplicate caption',
  'near-duplicate-sections': 'Sections say almost the same thing',
  'photo-number-mention': 'Mentions a photo number',
  'photo-description-opening': 'Starts like a photo description',
  length: 'Length outside the expected range',
}

// Phrases the writing prompt already forbids, plus common stock phrases.
const BANNED_PATTERNS = [
  /\bwhisper(?:s|ed|ing)?\b/i,
  /\btapestr(?:y|ies)\b/i,
  /\bsymphon(?:y|ies)\b/i,
  /\bechoe?(?:s|d)?\b/i,
  /\bechoing\b/i,
  /\bserendipit(?:y|ous|ously)\b/i,
  /\btimeless\b/i,
  /\bfleeting\b/i,
  /\bethereal\b/i,
  /\bsanctuar(?:y|ies)\b/i,
  /\bhaven\b/i,
  /\bhearts? beat(?:s|ing)? as one\b/i,
  /\bcanvas of (?:memories|life|the day)\b/i,
  /\bin the quietest moments\b/i,
  /\btestament to\b/i,
  /\bdance of\b/i,
  /\bkaleidoscope\b/i,
  /\bmosaic of\b/i,
  /\bunforgettable\b/i,
  /\bunspoken\b/i,
  /\bnestled\b/i,
  /\bbathed in\b/i,
  /\bgolden hues?\b/i,
  /\bpainted the sky\b/i,
  /\bhustle and bustle\b/i,
  /\blittle did (?:we|i) know\b/i,
  /\bstolen moments?\b/i,
  /\bcherish(?:ed|ing)? (?:every|each|the) (?:moment|memory)\b/i,
  /\bthe journey\b/i,
  /\bmagical\b/i,
]

const PHOTO_DESCRIPTION_OPENING = /^\s*(?:this|the|an?)\s+(?:photo|picture|image|photograph|snapshot|shot)\b|^\s*(?:photo|image|picture)\s+(?:of|shows)\b/i

const SMALL_WORDS = new Set(['a', 'an', 'and', 'at', 'for', 'from', 'in', 'of', 'on', 'or', 'the', 'to', 'with', 'by', 'but', 'as'])

const NOTE_STOP_WORDS = new Set([
  'about', 'after', 'again', 'also', 'around', 'because', 'been', 'before', 'being', 'came', 'could', 'down',
  'each', 'from', 'going', 'goes', 'have', 'here', 'into', 'just', 'like', 'made', 'make', 'more', 'most',
  'much', 'only', 'over', 'really', 'same', 'some', 'still', 'such', 'than', 'that', 'their', 'them', 'then',
  'there', 'these', 'they', 'this', 'those', 'through', 'took', 'very', 'want', 'wanted', 'was', 'were',
  'what', 'when', 'where', 'which', 'while', 'will', 'with', 'would', 'your', 'today', 'went', 'got', 'get',
])

const LENGTH_RULES = {
  title: { minWords: 2, maxWords: 7, maxSentences: 1 },
  summary: { minWords: 6, maxWords: 45, maxSentences: 2 },
  quote: { minWords: 3, maxWords: 35, maxSentences: 2 },
  caption: { minWords: 3, maxWords: 12, maxSentences: 1 },
  body: { minWords: 5, maxWords: 70, maxSentences: 3 },
}

const WORD_PATTERN = /[\p{L}\p{N}][\p{L}\p{N}'’-]*/gu

export function wordsOf(text) {
  return String(text ?? '').match(WORD_PATTERN) || []
}

function normaliseWord(word) {
  return word.toLowerCase().replace(/’/g, "'").replace(/'s$/, '')
}

function sentenceCount(text) {
  return String(text ?? '')
    .split(/[.!?]+(?:\s+|$)/)
    .filter((part) => part.trim().length > 0).length
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0
}

// Every piece of text in a memoir, with a label saying where it came from.
export function memoirTexts(draft) {
  const out = []
  if (!draft || typeof draft !== 'object') return out
  if (typeof draft.title === 'string') out.push({ where: 'title', field: 'title', text: draft.title })
  if (typeof draft.summary === 'string') out.push({ where: 'summary', field: 'summary', text: draft.summary })
  if (typeof draft.quote === 'string') out.push({ where: 'quote', field: 'quote', text: draft.quote })
  const sections = Array.isArray(draft.sections) ? draft.sections : []
  sections.forEach((section, index) => {
    if (!section || typeof section !== 'object') return
    if (typeof section.caption === 'string') {
      out.push({ where: `photo ${index + 1} caption`, field: 'caption', text: section.caption, section: index })
    }
    if (typeof section.body === 'string') {
      out.push({ where: `photo ${index + 1} text`, field: 'body', text: section.body, section: index })
    }
  })
  return out
}

/** Banned phrases and stock cliches. Returns [{ where, phrase }]. */
export function findBannedPhrases(draft) {
  const found = []
  for (const { where, text } of memoirTexts(draft)) {
    const inText = []
    for (const pattern of BANNED_PATTERNS) {
      const match = text.match(pattern)
      if (match) inText.push({ where, phrase: match[0], at: match.index })
    }
    inText.sort((a, b) => a.at - b.at)
    for (const { phrase } of inText) found.push({ where, phrase })
  }
  return found
}

function isTitleCased(text) {
  const words = wordsOf(text)
  if (words.length < 2) return false
  return words.every((word) => SMALL_WORDS.has(word.toLowerCase()) || /^\p{Lu}/u.test(word))
}

function capitalisedPhrases(text) {
  const source = String(text ?? '')
  const candidates = []
  const pattern = new RegExp(WORD_PATTERN.source, 'gu')
  let match
  while ((match = pattern.exec(source)) !== null) {
    const word = match[0]
    if (!/^\p{Lu}\p{Ll}/u.test(word)) continue
    const before = source.slice(0, match.index).replace(/[\s"'“”‘’([]+$/u, '')
    const startsSentence = before === '' || /[.!?…]$/.test(before)
    if (startsSentence) continue
    candidates.push({ word, start: match.index, end: match.index + word.length })
  }

  const phrases = []
  for (const candidate of candidates) {
    const last = phrases[phrases.length - 1]
    if (last && /^[ ]$/.test(source.slice(last.end, candidate.start))) {
      last.words.push(candidate.word)
      last.end = candidate.end
    } else {
      phrases.push({ words: [candidate.word], end: candidate.end })
    }
  }
  return phrases.map((phrase) => phrase.words)
}

/**
 * Capitalised words in the middle of a sentence that the note does not contain.
 * That is a sign of an invented name or place, or just an odd capital. A person decides.
 */
export function findPossibleInventedNames(draft, note = '') {
  const known = new Set(wordsOf(note).map(normaliseWord))
  const found = []
  for (const { where, text } of memoirTexts(draft)) {
    if (isTitleCased(text)) continue
    for (const words of capitalisedPhrases(text)) {
      const unknown = words.filter((word) => !known.has(normaliseWord(word)))
      if (unknown.length === 0) continue
      found.push({ where, name: words.join(' ').replace(/['’]s$/i, '') })
    }
  }
  return found
}

function openingOf(text, count) {
  return wordsOf(text)
    .slice(0, count)
    .map((word) => word.toLowerCase())
    .join(' ')
}

/** Sections of one memoir that start the same way. Returns [{ opening, sections }]. */
export function findRepeatedOpenings(draft) {
  const sections = Array.isArray(draft?.sections) ? draft.sections : []
  const found = []

  for (const field of ['body', 'caption']) {
    const byTwo = new Map()
    sections.forEach((section, index) => {
      const opening = openingOf(section?.[field], 2)
      if (!opening || opening.split(' ').length < 2) return
      byTwo.set(opening, [...(byTwo.get(opening) || []), index + 1])
    })
    for (const [opening, indexes] of byTwo) {
      if (indexes.length >= 2) found.push({ field, opening, sections: indexes })
    }

    const byOne = new Map()
    sections.forEach((section, index) => {
      const opening = openingOf(section?.[field], 1)
      if (!opening) return
      byOne.set(opening, [...(byOne.get(opening) || []), index + 1])
    })
    for (const [opening, indexes] of byOne) {
      if (indexes.length >= 3 && indexes.length / sections.length >= 0.6) {
        found.push({ field, opening, sections: indexes })
      }
    }
  }
  return found
}

/**
 * Compare many memoirs. A stock opening that shows up again and again across different
 * photo sets is a habit of the model. items: [{ id, draft }]. Returns { [id]: [{ opening }] }.
 */
export function findCrossMemoirRepeats(items, { minCount = 3, minShare = 0.4 } = {}) {
  const usable = items.filter((item) => item?.draft && typeof item.draft === 'object')
  const result = {}
  if (usable.length < minCount) return result

  const groups = new Map()
  for (const item of usable) {
    const openings = new Set()
    const summary = openingOf(item.draft.summary, 3)
    if (summary.split(' ').length >= 3) openings.add(`summary: ${summary}`)
    const sections = Array.isArray(item.draft.sections) ? item.draft.sections : []
    const first = openingOf(sections[0]?.body, 3)
    if (first.split(' ').length >= 3) openings.add(`first text: ${first}`)
    const title = String(item.draft.title ?? '').trim().toLowerCase()
    if (title) openings.add(`title: ${title}`)
    for (const key of openings) groups.set(key, [...(groups.get(key) || []), item.id])
  }

  for (const [opening, ids] of groups) {
    if (ids.length >= minCount && ids.length / usable.length >= minShare) {
      for (const id of ids) result[id] = [...(result[id] || []), { opening, count: ids.length }]
    }
  }
  return result
}

function noteKeywords(note) {
  const seen = new Set()
  for (const token of wordsOf(note)) {
    const word = normaliseWord(token)
    const hasDigit = /\d/.test(word)
    if ((word.length >= 4 && !NOTE_STOP_WORDS.has(word)) || (hasDigit && word.length >= 2)) seen.add(word)
  }
  return [...seen]
}

function sameStem(a, b) {
  if (a === b) return true
  if (a.length < 4 || b.length < 4) return false
  return a.slice(0, 4) === b.slice(0, 4)
}

/**
 * How much of the author's note shows up in the written memoir.
 * Returns null when there is no note, else { keywords, used, missing, coverage }.
 */
export function checkNoteUse(draft, note) {
  const keywords = noteKeywords(note)
  if (keywords.length === 0) return null
  const draftWords = [...new Set(memoirTexts(draft).flatMap(({ text }) => wordsOf(text).map(normaliseWord)))]
  const used = keywords.filter((keyword) => draftWords.some((word) => sameStem(word, keyword)))
  const missing = keywords.filter((keyword) => !used.includes(keyword))
  return { keywords, used, missing, coverage: used.length / keywords.length }
}

function contentWordSet(text) {
  return new Set(wordsOf(text).map(normaliseWord).filter((word) => word.length >= 4 && !NOTE_STOP_WORDS.has(word)))
}

function jaccard(a, b) {
  if (a.size === 0 || b.size === 0) return 0
  let shared = 0
  for (const word of a) if (b.has(word)) shared += 1
  return shared / (a.size + b.size - shared)
}

/**
 * Structural signs that text is not tied to its photo. Nothing here looks at the pictures;
 * a person still has to check that each caption fits its photo.
 * photos: [{ id }] in order, or omit it.
 */
export function findMismatchSigns(draft, photos) {
  const found = []
  const sections = Array.isArray(draft?.sections) ? draft.sections : []

  if (Array.isArray(photos)) {
    if (sections.length !== photos.length) {
      found.push({
        code: 'section-count',
        where: 'sections',
        detail: `${sections.length} sections for ${photos.length} photos`,
      })
    }
    sections.forEach((section, index) => {
      const expected = photos[index]?.id
      if (expected !== undefined && section?.assetId !== expected) {
        found.push({
          code: 'asset-mismatch',
          where: `photo ${index + 1}`,
          detail: `section points at "${section?.assetId ?? ''}", expected "${expected}"`,
        })
      }
    })
  }

  const captions = new Map()
  sections.forEach((section, index) => {
    const caption = String(section?.caption ?? '').trim().toLowerCase()
    if (!caption) return
    captions.set(caption, [...(captions.get(caption) || []), index + 1])
  })
  for (const [caption, indexes] of captions) {
    if (indexes.length >= 2) {
      found.push({ code: 'duplicate-caption', where: `photos ${indexes.join(', ')}`, detail: `same caption: "${caption}"` })
    }
  }

  const sets = sections.map((section) => contentWordSet(`${section?.caption ?? ''} ${section?.body ?? ''}`))
  for (let i = 0; i < sections.length; i += 1) {
    for (let j = i + 1; j < sections.length; j += 1) {
      const overlap = jaccard(sets[i], sets[j])
      if (overlap >= 0.6) {
        found.push({
          code: 'near-duplicate-sections',
          where: `photos ${i + 1} and ${j + 1}`,
          detail: `${Math.round(overlap * 100)}% of the same words`,
        })
      }
    }
  }

  sections.forEach((section, index) => {
    const text = `${section?.caption ?? ''} ${section?.body ?? ''}`
    const mention = text.match(/\b(?:photo|picture|image|pic)\s+#?(\d{1,2})\b/i)
    if (mention) {
      found.push({
        code: 'photo-number-mention',
        where: `photo ${index + 1}`,
        detail: `text says "${mention[0]}"`,
      })
    }
  })

  return found
}

/** Fields whose length is outside the range the prompt asks for. Returns [{ where, detail }]. */
export function checkLengths(draft) {
  const found = []
  for (const { where, field, text } of memoirTexts(draft)) {
    const rule = LENGTH_RULES[field]
    if (!rule) continue
    const words = wordsOf(text).length
    const sentences = sentenceCount(text)
    if (words < rule.minWords || words > rule.maxWords) {
      found.push({
        where,
        detail: `${words} words (expected ${rule.minWords} to ${rule.maxWords})`,
      })
    } else if (sentences > rule.maxSentences) {
      found.push({
        where,
        detail: `${sentences} sentences (expected at most ${rule.maxSentences})`,
      })
    }
  }
  return found
}

function lengthStats(draft) {
  const sections = Array.isArray(draft?.sections) ? draft.sections : []
  const sectionWords = sections.map(
    (section) => wordsOf(section?.caption).length + wordsOf(section?.body).length,
  )
  return {
    titleWords: wordsOf(draft?.title).length,
    summaryWords: wordsOf(draft?.summary).length,
    quoteWords: wordsOf(draft?.quote).length,
    sectionWords,
    totalWords: memoirTexts(draft).reduce((sum, { text }) => sum + wordsOf(text).length, 0),
  }
}

/** Does this diagnostics block say the text came from a fallback or template? */
export function isNotAiWritten(diagnostics) {
  if (!diagnostics || typeof diagnostics !== 'object') return false
  const pattern = /fallback|template/i
  return [diagnostics.backend, diagnostics.reason, diagnostics.runtime]
    .some((value) => typeof value === 'string' && pattern.test(value))
}

/**
 * Run every automatic check on one memoir.
 * options: { note, photos: [{ id }], aiWritten (default true) }
 * Returns { flags: [{ code, where, detail }], stats }.
 */
export function checkMemoir(draft, { note = '', photos, aiWritten = true } = {}) {
  const flags = []
  const add = (code, where, detail) => flags.push({ code, where, detail })

  if (aiWritten === false) {
    add('not-ai-written', 'whole memoir', 'A fallback or template wrote this, so scoring it says nothing about the AI.')
  }

  const valid = draft
    && typeof draft === 'object'
    && isNonEmptyString(draft.title)
    && isNonEmptyString(draft.summary)
    && isNonEmptyString(draft.quote)
    && Array.isArray(draft.sections)
    && draft.sections.length > 0
    && draft.sections.every((section) => section && isNonEmptyString(section.caption) && isNonEmptyString(section.body))
  if (!valid) {
    add('invalid-draft', 'whole memoir', 'The title, summary, quote or a caption or text is empty or missing.')
  }

  if (draft && typeof draft === 'object') {
    for (const { where, phrase } of findBannedPhrases(draft)) add('banned-phrase', where, `uses "${phrase}"`)
    for (const { where, name } of findPossibleInventedNames(draft, note)) {
      add('possible-invented-name', where, `"${name}" is not in the note`)
    }
    for (const { field, opening, sections } of findRepeatedOpenings(draft)) {
      add('repeated-opening', `photos ${sections.join(', ')}`, `${field} starts with "${opening}" more than once`)
    }
    for (const { where, text } of memoirTexts(draft)) {
      if (PHOTO_DESCRIPTION_OPENING.test(text)) {
        add('photo-description-opening', where, `starts "${wordsOf(text).slice(0, 4).join(' ')}"`)
      }
    }

    const noteUse = checkNoteUse(draft, note)
    if (noteUse && (noteUse.used.length === 0 || (noteUse.keywords.length >= 3 && noteUse.coverage < 0.3))) {
      add(
        'note-ignored',
        'whole memoir',
        `uses ${noteUse.used.length} of ${noteUse.keywords.length} note words; missing: ${noteUse.missing.slice(0, 8).join(', ')}`,
      )
    }

    for (const sign of findMismatchSigns(draft, photos)) add(sign.code, sign.where, sign.detail)
    for (const { where, detail } of checkLengths(draft)) add('length', where, detail)
  }

  return { flags, stats: lengthStats(draft) }
}

/** Count flags by code. flagLists: array of flag arrays. */
export function countFlags(flagLists) {
  const counts = {}
  for (const flags of flagLists) {
    for (const flag of flags) counts[flag.code] = (counts[flag.code] || 0) + 1
  }
  return counts
}
