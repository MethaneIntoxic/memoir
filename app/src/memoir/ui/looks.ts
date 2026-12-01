import type { ChromaThemeTokens } from '../palette.ts'
import type { Theme } from '../types.ts'

export type LookOption = {
  value: Theme
  label: string
  hint: string
  /** Page background and ink, for a two-tone preview swatch. Empty for photo-derived looks. */
  preview: [string, string] | null
}

/** The memoir looks, in display order. Stored values must not change. */
export const LOOK_OPTIONS: LookOption[] = [
  { value: 'soft-archive', label: 'Paper', hint: 'Warm white, black ink', preview: ['#fbf8f2', '#1c1a17'] },
  { value: 'noir-journal', label: 'Night', hint: 'Dark page, cream ink', preview: ['#161513', '#efe8dc'] },
  { value: 'film-notes', label: 'Blueprint', hint: 'Pale blue, navy ink', preview: ['#eef2f6', '#13284a'] },
  { value: 'photo-chroma', label: 'From your photos', hint: 'Colours taken from this memoir', preview: null },
]

export function lookLabel(theme: Theme): string {
  return LOOK_OPTIONS.find((option) => option.value === theme)?.label ?? 'Paper'
}

/** Inline --page-* tokens for the photo-derived look. */
export function buildPageChromaVars(tokens: ChromaThemeTokens | null | undefined): Record<string, string> {
  if (!tokens) return {}
  return {
    '--page-bg': tokens.paper,
    '--page-surface': tokens.surface,
    '--page-ink': tokens.ink,
    '--page-ink-2': tokens.inkSoft,
    '--page-muted': tokens.muted,
    '--page-line': tokens.border,
    '--page-accent': tokens.accent,
  }
}
