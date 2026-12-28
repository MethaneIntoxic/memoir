import { normalizeDay, normalizeStoredDay } from './dates.mjs'

const tones = ['romantic', 'playful', 'diary', 'editorial']
const themes = ['noir-journal', 'soft-archive', 'film-notes', 'photo-chroma']
// How the day felt, best first. Absent on a memoir means the person did not say.
const feelings = ['great', 'good', 'okay', 'low', 'rough']
const musicProviders = new Set(['spotify', 'apple', 'youtube', 'soundcloud', 'web'])
const MAX_AUDIO_DATA_URL_LENGTH = 9 * 1024 * 1024
// Three minutes of speech. The app asks for 32 kbps (about 1 MiB), but Safari may record several times that.
const MAX_VOICE_SECONDS = 180
const MAX_VOICE_DATA_URL_LENGTH = 8 * 1024 * 1024
// Link text is checked before and after URL normalisation, which can turn one character into nine
// ("é" becomes "%C3%A9" and a three-byte character becomes nine characters). The same limit on both
// sides means a link that loads once loads again, and every link of 600 characters or fewer that was
// accepted before is still accepted.
const MAX_LINK_LENGTH = 600 * 9

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readString(value) {
  return typeof value === 'string' ? value : null
}

function readNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function readBoolean(value) {
  return typeof value === 'boolean' ? value : null
}

function notNull(value) {
  return value !== null
}

function parseTone(value) {
  return typeof value === 'string' && tones.includes(value) ? value : null
}

function parseTheme(value) {
  return typeof value === 'string' && themes.includes(value) ? value : null
}

function parseFeeling(value) {
  return typeof value === 'string' && feelings.includes(value) ? value : null
}

/** "Felt good" for a feeling, or '' when there is none (or it is not one of the known words). */
function describeFeeling(value) {
  const feeling = parseFeeling(value)
  return feeling ? `Felt ${feeling}` : ''
}

// People and places the person typed for a day. Plain text, never looked up and never a location.
const MAX_NAME_LENGTH = 60
const MAX_NAME_COUNT = 20

/**
 * What makes two names the same: composed (NFC) and case-folded, so "José" typed two ways, "Straße" and
 * "STRASSE", and "İzmir" and "izmir" are each one name. Used to dedupe, filter, count and merge.
 */
function nameKey(name) {
  return String(name ?? '')
    .normalize('NFC')
    .replace(/\u0130/g, 'i')
    .toLowerCase()
    .replace(/\u00df/g, 'ss')
    .replace(/\u1e9e/g, 'ss')
}

const graphemes = typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  : null

/**
 * Cuts text to `limit` characters as a person sees them (a flag, an emoji with a skin tone or a joined
 * family is one), never in the middle of one. Without Intl.Segmenter it cuts by code points.
 * A hard limit on UTF-16 units keeps a pathological pile of combining marks small.
 */
function cutName(text, limit) {
  const parts = graphemes ? Array.from(graphemes.segment(text), (part) => part.segment) : Array.from(text)
  let out = ''
  let count = 0
  for (const part of parts) {
    if (count >= limit || out.length + part.length > limit * 4) break
    out += part
    count += 1
  }
  return out
}

/**
 * Cleans one list of names: only text entries, trimmed, inner whitespace collapsed to single spaces,
 * empty ones dropped, each cut to MAX_NAME_LENGTH, repeats (ignoring case) dropped keeping the first
 * spelling, and at most MAX_NAME_COUNT kept. Returns null (not an empty list) when nothing is left,
 * so a memoir with no names carries no field.
 */
function parseNames(value) {
  if (!Array.isArray(value)) return null
  const seen = new Set()
  const names = []
  for (const entry of value) {
    if (typeof entry !== 'string') continue
    const name = cutName(entry.normalize('NFC').replace(/\s+/g, ' ').trim(), MAX_NAME_LENGTH).trim()
    if (!name) continue
    const key = nameKey(name)
    if (seen.has(key)) continue
    seen.add(key)
    names.push(name)
    if (names.length >= MAX_NAME_COUNT) break
  }
  return names.length ? names : null
}

/** The trip a day belongs to: one name, cleaned like the others, or null. */
function parseTrip(value) {
  return parseNames([value])?.[0] ?? null
}

/** "With Mum, Sam · In Tokyo" for a memoir's people and places, or '' when it has neither. */
function describeCompany(memoir) {
  const people = parseNames(memoir?.people)
  const places = parseNames(memoir?.places)
  return [people ? `With ${people.join(', ')}` : '', places ? `In ${places.join(', ')}` : '']
    .filter(Boolean)
    .join(' · ')
}

// The person's own line about a day, kept as typed. Never sent to the AI.
const MAX_OWN_WORDS_LENGTH = 280

/**
 * Cleans the person's own words: only text, line endings made "\n", the ends trimmed, cut to
 * MAX_OWN_WORDS_LENGTH characters (never in the middle of a surrogate pair). Everything inside is kept
 * exactly as typed. Returns null (not '') when nothing is left, so a memoir without them carries no field.
 */
function parseOwnWords(value) {
  if (typeof value !== 'string') return null
  let text = value.replace(/\r\n?/g, '\n').trim()
  if (text.length > MAX_OWN_WORDS_LENGTH) {
    text = text.slice(0, MAX_OWN_WORDS_LENGTH)
    // A cut between the two halves of a pair would leave a lone half.
    if (/[\ud800-\udbff]/.test(text.at(-1))) text = text.slice(0, -1)
    text = text.trimEnd()
  }
  return text ? text : null
}

function parseHexColor(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed.toLowerCase() : null
}

function parseSafeHttpUrl(value) {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > MAX_LINK_LENGTH) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      const normalized = parsed.toString()
      return normalized.length > MAX_LINK_LENGTH ? null : normalized
    }
  } catch {
    return null
  }
  return null
}

function parseMusicTrack(value) {
  if (!isRecord(value)) return null
  const kind = readString(value.kind)
  const name = readString(value.name)?.trim().slice(0, 140) || ''
  if (kind === 'audio') {
    const dataUrl = readString(value.dataUrl)?.trim() || ''
    if (!dataUrl || dataUrl.length > MAX_AUDIO_DATA_URL_LENGTH) return null
    if (!/^data:audio\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+$/i.test(dataUrl)) return null
    return {
      kind: 'audio',
      name: name || 'Attached audio',
      dataUrl,
    }
  }
  if (kind === 'link') {
    const url = parseSafeHttpUrl(value.url)
    if (!url) return null
    const rawProvider = readString(value.provider)?.toLowerCase() || 'web'
    const provider = musicProviders.has(rawProvider) ? rawProvider : 'web'
    return {
      kind: 'link',
      name: name || 'Soundtrack link',
      url,
      provider,
    }
  }
  return null
}

/** The person's own recording about a day. Anything unusable drops the note; the memoir stays. */
function parseVoiceNote(value) {
  if (!isRecord(value)) return null
  const dataUrl = readString(value.dataUrl) ?? ''
  const seconds = readNumber(value.seconds)
  const recordedAt = readString(value.recordedAt)
  if (dataUrl.length > MAX_VOICE_DATA_URL_LENGTH || !/^data:audio\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/]+={0,2}$/.test(dataUrl)) return null
  // A little slack: the clock that stops a recording is not the one that counts it.
  if (seconds === null || seconds <= 0 || seconds > MAX_VOICE_SECONDS + 5) return null
  if (!recordedAt || recordedAt.length > 40 || Number.isNaN(Date.parse(recordedAt))) return null
  return { dataUrl, seconds, recordedAt }
}

function parseAsset(value) {
  if (!isRecord(value)) {
    return null
  }

  const id = readString(value.id)
  const name = readString(value.name)
  const dataUrl = readString(value.dataUrl)
  const width = readNumber(value.width)
  const height = readNumber(value.height)

  if (!id || !name || !dataUrl || width === null || height === null) {
    return null
  }

  // An unusable capture date is dropped; the photo itself stays.
  const takenAt = normalizeStoredDay(value.takenAt)

  return { id, name, dataUrl, width, height, ...(takenAt ? { takenAt } : {}) }
}

function parseSection(value) {
  if (!isRecord(value)) {
    return null
  }

  const id = readString(value.id)
  const assetId = readString(value.assetId)
  const caption = readString(value.caption)
  const body = readString(value.body)

  if (!id || !assetId || caption === null || body === null) {
    return null
  }

  return { id, assetId, caption, body }
}

function parseStringList(value) {
  if (!Array.isArray(value)) {
    return null
  }

  const strings = value.filter((entry) => typeof entry === 'string' && entry.length > 0)
  return strings.length ? strings : null
}

function parseDiagnostics(value) {
  if (!isRecord(value)) {
    return {
      backend: 'local-prototype',
      model: 'unknown',
      reason: 'Diagnostics unavailable',
    }
  }

  const backend = readString(value.backend) ?? 'local-prototype'
  const model = readString(value.model) ?? 'unknown'
  const reason = readString(value.reason) ?? 'Diagnostics unavailable'
  const runtime = readString(value.runtime)
  const stage = readString(value.stage)
  const generatedAt = readString(value.generatedAt)
  const available = readBoolean(value.available)
  const modelInstalled = readBoolean(value.modelInstalled)
  const assetCount = readNumber(value.assetCount)
  const inputWarnings = parseStringList(value.inputWarnings)
  const storyQualityWarnings = parseStringList(value.storyQualityWarnings)

  return {
    backend,
    model,
    reason,
    ...(runtime ? { runtime } : {}),
    ...(stage ? { stage } : {}),
    ...(generatedAt ? { generatedAt } : {}),
    ...(available === null ? {} : { available }),
    ...(modelInstalled === null ? {} : { modelInstalled }),
    ...(assetCount === null ? {} : { assetCount }),
    ...(inputWarnings ? { inputWarnings } : {}),
    ...(storyQualityWarnings ? { storyQualityWarnings } : {}),
  }
}

function parseSectionList(value) {
  if (!Array.isArray(value)) {
    return null
  }

  const sections = value.map(parseSection)
  return sections.every(notNull) ? sections : null
}

function parseAssetList(value) {
  if (!Array.isArray(value)) {
    return null
  }

  const assets = value.map(parseAsset)
  return assets.every(notNull) ? assets : null
}

function parseMemoir(value) {
  if (!isRecord(value)) {
    return null
  }

  const id = readString(value.id)
  const createdAt = readString(value.createdAt)
  const updatedAt = readString(value.updatedAt)
  const title = readString(value.title)
  const summary = readString(value.summary)
  const quote = readString(value.quote)
  const tone = parseTone(value.tone)
  const theme = parseTheme(value.theme)
  const notes = readString(value.notes)
  const musicCue = readString(value.musicCue)
  const assets = parseAssetList(value.assets)
  const sections = parseSectionList(value.sections)
  const accentColor = parseHexColor(value.accentColor)
  const musicTrack = parseMusicTrack(value.musicTrack)
  const voiceNote = parseVoiceNote(value.voiceNote)
  // An unusable day is dropped; the memoir falls back to the local day it was created.
  const dayDate = normalizeStoredDay(value.dayDate)
  // An unknown feeling is dropped; the memoir keeps working with none set.
  const feeling = parseFeeling(value.feeling)
  // A capsule date is any real day, including one in the future. An unusable one is dropped; the memoir is then not sealed.
  const sealedUntil = normalizeDay(value.sealedUntil)
  // The day a time capsule opened, kept after the seal is gone from the stored record (docs/19 3.10).
  const capsuleOpenedOn = normalizeDay(value.capsuleOpenedOn)
  // Names of people and places are cleaned; a list that is not a list of text is dropped.
  const people = parseNames(value.people)
  const places = parseNames(value.places)
  // The person's own words are trimmed and capped; anything that is not text is dropped.
  const ownWords = parseOwnWords(value.ownWords)
  const trip = parseTrip(value.trip)

  if (
    !id ||
    !createdAt ||
    !updatedAt ||
    title === null ||
    summary === null ||
    quote === null ||
    !tone ||
    !theme ||
    notes === null ||
    musicCue === null ||
    !assets ||
    !sections
  ) {
    return null
  }

  const assetIds = new Set(assets.map((asset) => asset.id))
  const repairedSections = sections
    .map((section, index) =>
      assetIds.has(section.assetId)
        ? section
        : {
            ...section,
            assetId: assets[index]?.id ?? assets[0]?.id ?? section.assetId,
          },
    )
    .filter((section) => assetIds.has(section.assetId))

  if (!assets.length || !repairedSections.length) {
    return null
  }

  return {
    id,
    createdAt,
    updatedAt,
    ...(dayDate ? { dayDate } : {}),
    ...(feeling ? { feeling } : {}),
    ...(sealedUntil ? { sealedUntil } : {}),
    ...(capsuleOpenedOn ? { capsuleOpenedOn } : {}),
    ...(people ? { people } : {}),
    ...(places ? { places } : {}),
    ...(ownWords ? { ownWords } : {}),
    ...(trip ? { trip } : {}),
    title,
    summary,
    quote,
    tone,
    theme,
    notes,
    musicCue,
    ...(accentColor ? { accentColor } : {}),
    ...(musicTrack ? { musicTrack } : {}),
    ...(voiceNote ? { voiceNote } : {}),
    assets,
    sections: repairedSections,
    diagnostics: parseDiagnostics(value.diagnostics),
  }
}

/**
 * True for a record that carries a seal: a `sealed` key or a top-level `sealedUntil` key. A build
 * without seal support must not show or edit such a record as plain content (docs/19 S1). This is not
 * part of `parseMemoir`: callers on a storage or incoming-file path ask it separately.
 */
function carriesSeal(value) {
  return isRecord(value) && (Object.hasOwn(value, 'sealed') || Object.hasOwn(value, 'sealedUntil'))
}

/**
 * True for a record whose seal a build with seal support still cannot honour: it has the envelope's
 * `sealed` key (an envelope belongs in a library, never in a single memoir file), or a `sealedUntil` key
 * whose value is not a real day. A real day is fine: `parseMemoir` keeps it.
 */
function carriesUnreadableSeal(value) {
  if (!isRecord(value)) return false
  return Object.hasOwn(value, 'sealed') || (Object.hasOwn(value, 'sealedUntil') && normalizeDay(value.sealedUntil) === null)
}

function parseMemoirList(value) {
  if (!Array.isArray(value)) {
    return []
  }

  return value.map(parseMemoir).filter(notNull)
}

function parseGenerateMemoirPayload(value) {
  if (!isRecord(value)) {
    return null
  }

  const title = readString(value.title)
  const summary = readString(value.summary)
  const quote = readString(value.quote)
  const sections = parseSectionList(value.sections)

  if (title === null || summary === null || quote === null || !sections) {
    return null
  }

  return {
    title,
    summary,
    quote,
    sections,
    diagnostics: parseDiagnostics(value.diagnostics),
  }
}

function parseRewriteText(value) {
  if (!isRecord(value)) {
    return null
  }

  const text = readString(value.text)
  return text && text.trim() ? text : null
}

function normalizeApiBase(value) {
  const trimmed = String(value || '').trim()
  const normalized = trimmed.replace(/\/+$/, '')
  return normalized || '/api'
}

export {
  MAX_VOICE_DATA_URL_LENGTH,
  MAX_VOICE_SECONDS,
  MAX_NAME_COUNT,
  MAX_OWN_WORDS_LENGTH,
  MAX_NAME_LENGTH,
  describeCompany,
  describeFeeling,
  feelings,
  carriesSeal,
  carriesUnreadableSeal,
  isRecord,
  nameKey,
  normalizeApiBase,
  parseAsset,
  parseDiagnostics,
  parseFeeling,
  parseGenerateMemoirPayload,
  parseMemoir,
  parseMemoirList,
  parseMusicTrack,
  parseNames,
  parseTrip,
  parseOwnWords,
  parseRewriteText,
  parseSection,
  themes,
  tones,
}
