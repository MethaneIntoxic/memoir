import { MAX_CLIENT_ASSETS } from './assets.ts'
import { describeSealProblem, isSealed, sealDay } from './capsule.ts'
import { formatDayName, memoirDay, todayDay } from './day-date.ts'
import { createId } from './ids.ts'
import { normalizeDay, normalizeStoredDay, parseFeeling, parseTrip } from '../../../packages/memoir-core/index.mjs'
import { parseOwnWords, typedOwnWords } from './own-words.ts'
import { addName, mergeNameLists, removeName, type NameKind } from './people-places.ts'
import type { Asset, Feeling, GenerateMemoirPayload, Memoir, MemoirMusicTrack, Theme, Tone } from './types.ts'
import { parseMemoir } from './validation.ts'

type CreateMemoirDraftInput = {
  assets: Asset[]
  tone: Tone
  theme: Theme
  notes: string
  /** The person's own line about the day. Kept on the memoir; never part of what is sent to the AI. */
  ownWords?: string
  musicCue: string
  accentColor?: string
  musicTrack?: MemoirMusicTrack | null
  /** The day the memoir is about, YYYY-MM-DD. Left out, the memoir uses the local day it was created. */
  dayDate?: string
  payload: GenerateMemoirPayload
}

export type SectionField = 'caption' | 'body'

function nowIso() {
  return new Date().toISOString()
}

export function createMemoirDraft({
  assets,
  tone,
  theme,
  notes,
  ownWords,
  musicCue,
  accentColor,
  musicTrack,
  dayDate,
  payload,
}: CreateMemoirDraftInput): Memoir {
  const timestamp = nowIso()
  const day = normalizeDay(dayDate)
  const words = parseOwnWords(ownWords)

  return {
    id: createId(),
    createdAt: timestamp,
    updatedAt: timestamp,
    ...(day ? { dayDate: day } : {}),
    ...(words ? { ownWords: words } : {}),
    title: payload.title,
    summary: payload.summary,
    quote: payload.quote,
    tone,
    theme,
    notes,
    musicCue,
    ...(accentColor ? { accentColor } : {}),
    ...(musicTrack ? { musicTrack } : {}),
    assets,
    sections: payload.sections,
    diagnostics: payload.diagnostics,
  }
}

/** `diagnostics.backend` of a memoir whose words are the person's own. */
export const WRITTEN_BY_HAND = 'written-by-hand'

type HandwrittenInput = Pick<CreateMemoirDraftInput, 'assets' | 'notes' | 'ownWords' | 'musicCue' | 'musicTrack'> & { dayDate: string }

/** A memoir with one empty chapter for each photo, for the person to write. The day stands in for a title until there is one. */
export function createHandwrittenMemoir({ dayDate, ...input }: HandwrittenInput): Memoir {
  return createMemoirDraft({
    ...input,
    dayDate,
    tone: 'diary',
    theme: 'soft-archive',
    payload: {
      title: formatDayName(dayDate),
      summary: '',
      quote: '',
      sections: input.assets.map(emptySection),
      diagnostics: { backend: WRITTEN_BY_HAND, model: 'none', reason: 'Written by the person.' },
    },
  })
}

function emptySection(asset: Asset) {
  return { id: createId(), assetId: asset.id, caption: '', body: '' }
}

/** False for a memoir that is still only photos: nothing to read in its summary, quote or chapters. */
export function hasStory(memoir: Pick<Memoir, 'summary' | 'quote' | 'sections'>): boolean {
  return [memoir.summary, memoir.quote, ...memoir.sections.flatMap(({ caption, body }) => [caption, body])].some((text) => text.trim() !== '')
}

/** `target` with the story, the photos and the details of `written`, a draft made for it. It stays the same memoir, with its names, feeling and dates. */
export function withStory(target: Memoir, written: Memoir): Memoir {
  const rest = { ...target }
  for (const field of ['ownWords', 'musicTrack', 'dayDate'] as const) delete rest[field]
  return { ...written, ...rest, ...pickStory(written), updatedAt: nowIso() }
}

function pickStory({ title, summary, quote, tone, notes, musicCue, assets, sections, diagnostics, ownWords, musicTrack, dayDate }: Memoir) {
  return {
    title, summary, quote, tone, notes, musicCue, assets, sections, diagnostics,
    ...(ownWords ? { ownWords } : {}), ...(musicTrack ? { musicTrack } : {}), ...(dayDate ? { dayDate } : {}),
  }
}

/** Shows another photo in one chapter. The old one goes unless another chapter shows it. */
export function replaceMemoirPhoto(memoir: Memoir, sectionId: string, asset: Asset): Memoir {
  const target = memoir.sections.find(({ id }) => id === sectionId)
  if (!target || target.assetId === asset.id) return memoir
  const sections = memoir.sections.map((section) => (section === target ? { ...section, assetId: asset.id } : section))
  const stillShown = sections.some(({ assetId }) => assetId === target.assetId)
  const assets = memoir.assets.flatMap((current) => (current.id !== target.assetId ? [current] : stillShown ? [current, asset] : [asset]))
  return updateMemoir(memoir, { assets, sections })
}

/** Adds photos at the end, each with an empty chapter, as far as there is room for them. */
export function addMemoirPhotos(memoir: Memoir, photos: readonly Asset[]): Memoir {
  const added = photos.slice(0, Math.max(0, MAX_CLIENT_ASSETS - memoir.assets.length))
  if (!added.length) return memoir
  return updateMemoir(memoir, { assets: [...memoir.assets, ...added], sections: [...memoir.sections, ...added.map(emptySection)] })
}

export function updateMemoir(memoir: Memoir, patch: Partial<Memoir>): Memoir {
  return {
    ...memoir,
    ...patch,
    updatedAt: nowIso(),
  }
}

/**
 * Moves a memoir to another day. The same memoir comes back when the day is not a real day, is
 * later than latestDay(), or is the day it already has, so a rejected or repeated entry is not an edit.
 */
export function updateMemoirDay(memoir: Memoir, day: string, now: Date = new Date()): Memoir {
  if (!normalizeStoredDay(day, now) || day === memoirDay(memoir)) {
    return memoir
  }

  return updateMemoir(memoir, { dayDate: day })
}

/**
 * Sets how the day felt, or clears it when `feeling` is null or is the feeling the memoir already
 * has (so tapping the chosen word again un-sets it). A word that is not a known feeling is not an
 * edit: the same memoir comes back.
 */
export function updateMemoirFeeling(memoir: Memoir, feeling: Feeling | null): Memoir {
  if (feeling !== null && !parseFeeling(feeling)) return memoir
  const next = feeling === memoir.feeling ? null : feeling
  if (next === null && memoir.feeling === undefined) return memoir
  const rest = { ...memoir }
  delete rest.feeling
  return { ...rest, ...(next ? { feeling: next } : {}), updatedAt: nowIso() }
}

/**
 * Sets the person's own words while they type: the text as typed (see typedOwnWords), or no field at all
 * when there is nothing but blanks. The same memoir comes back when nothing changes, so a repeated
 * entry is not an edit.
 */
export function updateMemoirOwnWords(memoir: Memoir, text: string): Memoir {
  const next = typedOwnWords(text)
  if ((next ?? undefined) === memoir.ownWords) return memoir
  const rest = { ...memoir }
  delete rest.ownWords
  return { ...rest, ...(next ? { ownWords: next } : {}), updatedAt: nowIso() }
}

/**
 * The memoir as it is stored: the person's own words trimmed and capped (typing leaves the ends alone),
 * and dropped when empty. The same memoir comes back when they are already clean.
 */
export function cleanOwnWordsForSave(memoir: Memoir): Memoir {
  const clean = parseOwnWords(memoir.ownWords) ?? undefined
  if (clean === memoir.ownWords) return memoir
  const rest = { ...memoir }
  delete rest.ownWords
  return { ...rest, ...(clean ? { ownWords: clean } : {}) }
}

/**
 * The open memoir with everything an earlier version said and showed. It stays the same memoir: its id, when it was made and its seal are
 * its own. The change is an ordinary edit, so Undo takes it back and nothing is stored until it is saved.
 */
export function bringBackVersion(memoir: Memoir, version: Memoir): Memoir {
  const content = { ...version }
  delete content.sealedUntil
  delete content.capsuleOpenedOn
  return {
    ...content,
    id: memoir.id,
    createdAt: memoir.createdAt,
    updatedAt: nowIso(),
    ...(memoir.sealedUntil ? { sealedUntil: memoir.sealedUntil } : {}),
    ...(memoir.capsuleOpenedOn ? { capsuleOpenedOn: memoir.capsuleOpenedOn } : {}),
  }
}

/** Puts the day on a trip, or takes it off (an empty name). A name that is the same once cleaned is not an edit. */
export function updateMemoirTrip(memoir: Memoir, name: string): Memoir {
  const trip = parseTrip(name)
  if (trip === (memoir.trip ?? null)) return memoir
  const rest = { ...memoir }
  delete rest.trip
  return { ...rest, ...(trip ? { trip } : {}), updatedAt: nowIso() }
}

/** Sets one list of names, leaving the field out (not empty) when there are none. */
function withNames(memoir: Memoir, kind: NameKind, names: string[]): Memoir {
  const rest = { ...memoir }
  delete rest[kind]
  return { ...rest, ...(names.length ? { [kind]: names } : {}), updatedAt: nowIso() }
}

/**
 * Adds a person or a place to the day. The same memoir comes back when the name is empty, already
 * there (ignoring case) or the list is full, so a rejected entry is not an edit.
 */
export function addMemoirName(memoir: Memoir, kind: NameKind, name: string): Memoir {
  const current = memoir[kind] ?? []
  const next = addName(current, name)
  return next.length === current.length ? memoir : withNames(memoir, kind, next)
}

/** Takes a person or a place off the day. The same memoir comes back when it was not there. */
export function removeMemoirName(memoir: Memoir, kind: NameKind, name: string): Memoir {
  const current = memoir[kind] ?? []
  const next = removeName(current, name)
  return next.length === current.length ? memoir : withNames(memoir, kind, next)
}

/**
 * Seals the memoir until a day, or opens it (clears the seal) when `day` is null. A day that is not a
 * real day after today is not an edit: the same memoir comes back. So is clearing a seal that is not there.
 * Opening early records the day it was opened as `capsuleOpenedOn`, so it still reads as a past time
 * capsule; sealing again clears that day.
 */
export function updateMemoirSealedUntil(memoir: Memoir, day: string | null, now: Date = new Date()): Memoir {
  const rest = { ...memoir }
  delete rest.sealedUntil
  if (day === null) {
    if (memoir.sealedUntil === undefined) return memoir
    const opened = isSealed(memoir, todayDay(now)) ? todayDay(now) : memoir.capsuleOpenedOn ?? sealDay(memoir)
    return { ...rest, ...(opened ? { capsuleOpenedOn: opened } : {}), updatedAt: nowIso() }
  }
  if (describeSealProblem(day, todayDay(now))) return memoir
  if (sealDay(memoir) === day) return memoir
  delete rest.capsuleOpenedOn
  return { ...rest, sealedUntil: day, updatedAt: nowIso() }
}

/**
 * A memoir whose seal day has come, as it is stored once it has been opened: the seal is gone and the day
 * it opened on is `capsuleOpenedOn`. Nothing else changes, not even `updatedAt`. The same memoir comes back
 * when there is no seal.
 */
export function settleCapsule(memoir: Memoir): Memoir {
  const day = sealDay(memoir)
  if (!day) return memoir
  const rest = { ...memoir }
  delete rest.sealedUntil
  return { ...rest, capsuleOpenedOn: sealDay({ sealedUntil: memoir.capsuleOpenedOn }) || day }
}

export function updateMemoirSection(memoir: Memoir, sectionId: string, field: SectionField, value: string): Memoir {
  const hasTarget = memoir.sections.some((section) => section.id === sectionId)
  if (!hasTarget) {
    return memoir
  }

  return updateMemoir(memoir, {
    sections: memoir.sections.map((section) =>
      section.id === sectionId ? { ...section, [field]: value } : section,
    ),
  })
}

export function resolveDraftAfterDelete(
  liveDraft: Memoir | null,
  before: Memoir[],
  deleted?: Pick<Memoir, 'id' | 'updatedAt'>,
): Memoir | null {
  // Keep local edits, even if they were made in the same millisecond as a saved revision.
  if (!liveDraft || isDraftUnsaved(liveDraft, before)) return liveDraft
  if (deleted && (liveDraft.id !== deleted.id || liveDraft.updatedAt !== deleted.updatedAt)) return liveDraft
  return null
}

/** A clean draft follows the stored revision. A draft with edits keeps its own text. */
export function resolveDraftAfterArchiveUpdate(
  draft: Memoir | null,
  before: Memoir[],
  stored: Memoir[],
): Memoir | null {
  if (!draft || isDraftUnsaved(draft, before)) return draft
  return stored.find((memoir) => memoir.id === draft.id) ?? draft
}

export type SectionRewrite = { memoirId: string; sectionId: string; field: SectionField; original: string }

export function rewriteButtonState(
  memoirId: string,
  sectionId: string,
  pending: SectionRewrite | null,
  limitReached: boolean,
) {
  return {
    busy: pending?.memoirId === memoirId && pending.sectionId === sectionId,
    disabled: pending !== null || limitReached,
  }
}

export function applySectionRewrite(draft: Memoir | null, request: SectionRewrite, text: string): Memoir | null {
  if (draft?.id !== request.memoirId) return null
  const section = draft.sections.find(({ id }) => id === request.sectionId)
  if (!section || section[request.field] !== request.original) return null
  return updateMemoirSection(draft, request.sectionId, request.field, text)
}

export function moveMemoirSection(memoir: Memoir, sectionId: string, direction: -1 | 1): Memoir {
  const index = memoir.sections.findIndex((section) => section.id === sectionId)
  const nextIndex = index + direction

  if (index < 0 || nextIndex < 0 || nextIndex >= memoir.sections.length) {
    return memoir
  }

  const sections = [...memoir.sections]
  const [target] = sections.splice(index, 1)

  if (!target) {
    return memoir
  }

  sections.splice(nextIndex, 0, target)
  return updateMemoir(memoir, { sections })
}

/**
 * Deletes a chapter and its photo. A photo that another chapter also shows stays. The last chapter cannot be deleted (a memoir
 * without one is not a memoir): the same memoir comes back, as it does for a chapter that is not there.
 */
export function deleteMemoirSection(memoir: Memoir, sectionId: string): Memoir {
  const target = memoir.sections.find((section) => section.id === sectionId)
  if (!target || memoir.sections.length < 2) return memoir
  const sections = memoir.sections.filter((section) => section !== target)
  const shown = sections.some((section) => section.assetId === target.assetId)
  return updateMemoir(memoir, {
    sections,
    ...(shown ? {} : { assets: memoir.assets.filter((asset) => asset.id !== target.assetId) }),
  })
}

/**
 * Decides what the open draft becomes once a save has finished writing.
 *
 * `liveDraft` is the draft as it is *now* (after the write), `savedFrom` is the
 * draft that was handed to storage, and `saved` is the copy that was stored.
 * Revisions are compared by identity, never by timestamp (two revisions can share
 * `updatedAt`). If the user kept editing, switched memoirs or closed the draft while
 * the write was in flight, the live draft wins so those changes are not lost (it
 * will correctly show as unsaved).
 */
export function resolveDraftAfterSave(liveDraft: Memoir | null, savedFrom: Memoir, saved: Memoir): Memoir | null {
  return liveDraft === savedFrom ? saved : liveDraft
}

export function mergeDraftForSave(draft: Memoir, base: Memoir | null, stored: Memoir | undefined): Memoir {
  if (!base || !stored) return draft

  const fields = new Set([...Object.keys(base), ...Object.keys(stored), ...Object.keys(draft)] as Array<keyof Memoir>)
  // The person's own words are compared as they are stored: trailing blanks they typed are not a change.
  const read = (memoir: Memoir, field: keyof Memoir): unknown => field === 'ownWords' ? parseOwnWords(memoir.ownWords) ?? undefined : memoir[field]
  const differs = (left: unknown, right: unknown) => !Object.is(left, right) && JSON.stringify(left) !== JSON.stringify(right)
  if (![...fields].some((field) => differs(read(base, field), read(stored, field)))) return draft

  const changes = [...fields].filter((field) => differs(read(base, field), read(draft, field)))
  const merged = { ...stored, ...Object.fromEntries(changes.map((field) => [field, draft[field]])), updatedAt: draft.updatedAt }
  // A field the draft cleared is absent, not present as undefined.
  for (const field of changes) if (merged[field] === undefined) delete (merged as Partial<Memoir>)[field]
  // Names are lists, so edits from two tabs are merged name by name: neither tab's added name is lost.
  for (const kind of ['people', 'places'] as const) {
    if (!changes.includes(kind)) continue
    const names = mergeNameLists(base[kind], draft[kind], stored[kind])
    if (names.length) merged[kind] = names
    else delete merged[kind]
  }
  const assetIds = new Set(merged.assets.map(({ id }) => id))
  if (merged.sections.some(({ assetId }) => !assetIds.has(assetId))) {
    merged.assets = draft.assets
    merged.sections = draft.sections
  }
  if (!parseMemoir(merged)) throw new Error('Invalid memoir after merging edits')
  return merged
}

/**
 * The open draft is unsaved unless it is the very same object as its archive entry.
 * A draft that is not in the archive at all is unsaved too.
 */
export function isDraftUnsaved(draft: Memoir | null, archive: Memoir[]): boolean {
  return draft !== null && draft !== archive.find((memoir) => memoir.id === draft.id)
}

/**
 * True while the New memoir screen holds work that would be lost by leaving it: photos, a note,
 * a song, or a date the person typed. Once a story is written the draft is what counts instead.
 */
export function hasUnsavedComposeWork(input: {
  draft: Memoir | null
  assets: readonly Asset[]
  notes: string
  ownWords?: string
  musicCue: string
  musicTrack: MemoirMusicTrack | null
  typedDay: string | null
  /** The saved memoir the story is being written for, as it was taken into the form. Nothing is lost by leaving while nothing has changed. */
  target?: Memoir | null
}): boolean {
  const { target } = input
  if (target && input.assets === target.assets && input.notes === target.notes && (input.ownWords ?? '') === (target.ownWords ?? '')
    && input.musicCue === target.musicCue && input.musicTrack === (target.musicTrack ?? null)
    && input.typedDay === (memoirDay(target) || null)) return false
  return input.draft === null
    && (input.assets.length > 0
      || input.notes.trim().length > 0
      || (input.ownWords ?? '').trim().length > 0
      || input.musicCue.trim().length > 0
      || input.musicTrack !== null
      || input.typedDay !== null)
}

/**
 * Puts the memoir first, replacing the one existing memoir with its id. Only the first such memoir is
 * replaced: any others with the same id are kept, so a library that holds duplicates loses nothing here.
 */
export function upsertMemoirInArchive(memoirs: Memoir[], memoir: Memoir): Memoir[] {
  const index = memoirs.findIndex((current) => current.id === memoir.id)
  return index < 0 ? [memoir, ...memoirs] : [memoir, ...memoirs.slice(0, index), ...memoirs.slice(index + 1)]
}
