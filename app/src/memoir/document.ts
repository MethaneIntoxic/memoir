import { createId } from './ids.ts'
import type { Asset, GenerateMemoirPayload, Memoir, MemoirMusicTrack, Theme, Tone } from './types.ts'

type CreateMemoirDraftInput = {
  assets: Asset[]
  tone: Tone
  theme: Theme
  notes: string
  musicCue: string
  accentColor?: string
  musicTrack?: MemoirMusicTrack | null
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
  musicCue,
  accentColor,
  musicTrack,
  payload,
}: CreateMemoirDraftInput): Memoir {
  const timestamp = nowIso()

  return {
    id: createId(),
    createdAt: timestamp,
    updatedAt: timestamp,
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

export function updateMemoir(memoir: Memoir, patch: Partial<Memoir>): Memoir {
  return {
    ...memoir,
    ...patch,
    updatedAt: nowIso(),
  }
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

/**
 * The open draft is unsaved unless it is the very same object as its archive entry.
 * A draft that is not in the archive at all is unsaved too.
 */
export function isDraftUnsaved(draft: Memoir | null, archive: Memoir[]): boolean {
  return draft !== null && draft !== archive.find((memoir) => memoir.id === draft.id)
}

export function upsertMemoirInArchive(memoirs: Memoir[], memoir: Memoir): Memoir[] {
  return [memoir, ...memoirs.filter((current) => current.id !== memoir.id)]
}
