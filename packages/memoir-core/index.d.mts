export type Tone = 'romantic' | 'playful' | 'diary' | 'editorial'
/** How a day felt. Absent on a memoir means the person did not say. */
export type Feeling = 'great' | 'good' | 'okay' | 'low' | 'rough'
export type Theme = 'noir-journal' | 'soft-archive' | 'film-notes' | 'photo-chroma'

export type MusicProvider = 'spotify' | 'apple' | 'youtube' | 'soundcloud' | 'web'

export type MemoirMusicTrack =
  | {
      kind: 'audio'
      name: string
      dataUrl: string
    }
  | {
      kind: 'link'
      name: string
      url: string
      provider?: MusicProvider
    }

/** The day colours the page reads: fill, text on the fill, day colour as text on white and on black, and the strip. */
export type HtmlDayPalette = {
  fill: string
  onFill: string
  ink: string
  inkDark: string
  swatches: string[]
}

export type HtmlThemeOverride = {
  bg: string
  paper: string
  card: string
  ink: string
  muted: string
  accent: string
  border: string
}

export type Asset = {
  id: string
  name: string
  dataUrl: string
  width: number
  height: number
  /** The day the photo was taken, as plain YYYY-MM-DD with no time zone. */
  takenAt?: string
}

export type Section = {
  id: string
  assetId: string
  caption: string
  body: string
}

export type MemoirDiagnostics = {
  backend: string
  model: string
  reason: string
  runtime?: string
  stage?: string
  generatedAt?: string
  available?: boolean
  modelInstalled?: boolean
  assetCount?: number
  inputWarnings?: string[]
  storyQualityWarnings?: string[]
}

/** The person's own recording about a day. It stays with the memoir and its backups: no shared file carries it. */
export type MemoirVoiceNote = {
  /** data:audio/...;base64,... */
  dataUrl: string
  seconds: number
  recordedAt: string
}

export type Memoir = {
  id: string
  createdAt: string
  updatedAt: string
  /** The day this memoir is about, as plain YYYY-MM-DD with no time zone. */
  dayDate?: string
  /** How the day felt. Absent when not set. */
  feeling?: Feeling
  /** The memoir is sealed until this day (plain YYYY-MM-DD, local, no time zone). Absent or past means open. */
  sealedUntil?: string
  /** The day a time capsule opened (YYYY-MM-DD). Set when a memoir whose seal day has passed is stored plain, or when it is opened early. */
  capsuleOpenedOn?: string
  /** Names of people in the day, typed by the person. Absent when there are none. */
  people?: string[]
  /** Names of places in the day, typed by the person. Absent when there are none. */
  places?: string[]
  /** The person's own line about the day, kept as typed (at most 280 characters). Never sent to the AI. Absent when empty. */
  ownWords?: string
  /** The trip the day belongs to. Days with the same name (ignoring case) are one trip. */
  trip?: string
  title: string
  summary: string
  quote: string
  tone: Tone
  theme: Theme
  notes: string
  musicCue: string
  accentColor?: string
  musicTrack?: MemoirMusicTrack
  voiceNote?: MemoirVoiceNote
  assets: Asset[]
  sections: Section[]
  diagnostics: MemoirDiagnostics
}

export type GenerateMemoirPayload = {
  title: string
  summary: string
  quote: string
  sections: Section[]
  diagnostics: MemoirDiagnostics
}

export type MemoirDiagnosticsExportPayload = {
  memoirId: string
  title: string
  createdAt: string
  updatedAt: string
  tone: Tone
  theme: Theme
  assetCount: number
  assets: Array<{
    id: string
    name: string
    width: number
    height: number
  }>
  diagnostics: MemoirDiagnostics
  prototype: {
    storage: string
    encryptedAtRest: false
    exportFormats: string[]
  }
}

export type MemoirSlide = {
  id: string
  index: number
  count: number
  width: 1080
  height: 1350
  aspectRatio: '4:5'
  fileName: string
  title: string
  summary: string
  quote: string
  tone: Tone
  theme: Theme
  caption: string
  body: string
  rawTitle: string
  rawSummary: string
  rawQuote: string
  rawCaption: string
  rawBody: string
  asset: Asset
}

export const INSTAGRAM_FEED_SLIDE_WIDTH: 1080
export const INSTAGRAM_FEED_SLIDE_HEIGHT: 1350

export type InstagramFeedSlideExportOptions = {
  renderSlide: (slide: MemoirSlide) => Uint8Array | Promise<Uint8Array>
  /** Makes the closing card (what the app puts on it) after the photo images; nothing back means no card. */
  renderDayCard?: () => Uint8Array | null | undefined | Promise<Uint8Array | null | undefined>
}

/** The manifest.json in the carousel zip. */
export type InstagramFeedSlideManifest = {
  format: string
  generatedAt: string
  title: string
  width: number
  height: number
  aspectRatio: '4:5'
  /** Every image in the zip, the closing card included. */
  slideCount: number
  /** The images that are a photo each: slideCount, less the closing card when there is one. */
  photoCount: number
  slides: Array<
    | { index: number; path: string; sectionId: string; assetId: string }
    | { index: number; path: string; kind: 'day-card' }
  >
}

export type InstagramFeedSlideFile = {
  name: string
  mimeType: 'image/png'
  content: Uint8Array
}

export type PortableMemoirResult = {
  manifest: Record<string, unknown>
  memoir: Memoir
  diagnostics: unknown
  exportMetadata: unknown
}

export const PORTABLE_MEMOIR_FORMAT: 'com.memoir.portable'
export const PORTABLE_MEMOIR_NEWER_VERSION: 'portable-memoir-newer-version'
export const PORTABLE_MEMOIR_MIME: 'application/vnd.memoir+zip'
export const PORTABLE_MEMOIR_VERSION: 1
export const mobileRuntimeManifests: Record<
  'android' | 'ios',
  {
    modelId: string
    runtimeId: string
    quantization: string
    modelFileName: string
    modelSource: string
    modelSha256: string
    modelSizeBytes: number
    contextSize: number
    maxTokens: number
    minimumMemoryClass: string
    deliveryMode: string
  }
>
export const nativeBridgeContracts: Record<string, string[]>
export const releaseArtifacts: Record<'windows' | 'android' | 'ios', { kind: string; extension: string; storeUpload: boolean }>
export const feelings: Feeling[]
export const MAX_NAME_COUNT: number
export const MAX_NAME_LENGTH: number
export const MAX_OWN_WORDS_LENGTH: number
export const MAX_VOICE_DATA_URL_LENGTH: number
export const MAX_VOICE_SECONDS: number
export const themes: Theme[]
export const tones: Tone[]

export function dayOfMonth(day: string): number | null
export function formatDay(day: string, locale: string | string[] | undefined, options?: Intl.DateTimeFormatOptions): string
export function formatDayHeading(day: string): string
export function latestDay(now?: Date): string
export function localDayOf(timestamp: string): string
export function memoirDay(memoir: { dayDate?: string; createdAt: string }): string
export function normalizeDay(value: unknown): string | null
export function normalizeStoredDay(value: unknown, now?: Date): string | null
export function todayDay(now?: Date): string

export function buildDiagnosticsFileName(title: string): string
export function buildMemoirDiagnosticsExport(memoir: Memoir): MemoirDiagnosticsExportPayload
export function buildMemoirFileName(title: string, extension?: string): string
export function buildMemoirSlides(memoir: Memoir): MemoirSlide[]
export function buildPortableMemoirArchive(memoir: Memoir): Uint8Array
export function buildPortableMemoirFileName(title: string): string
export function escapeHtml(text: string): string
export function exportInstagramFeedSlides(
  memoir: Memoir,
  options: InstagramFeedSlideExportOptions,
): Promise<Uint8Array>
export function renderInstagramFeedSlideFiles(
  memoir: Memoir,
  options: InstagramFeedSlideExportOptions,
): Promise<InstagramFeedSlideFile[]>
export function normalizeApiBase(value: string): string
export function describeCompany(memoir: { people?: unknown; places?: unknown } | null | undefined): string
export function describeFeeling(value: unknown): string
export function nameKey(name: string): string
export function parseNames(value: unknown): string[] | null
export function parseTrip(value: unknown): string | null
export function parseOwnWords(value: unknown): string | null
export function parseFeeling(value: unknown): Feeling | null
export function parseGenerateMemoirPayload(value: unknown): GenerateMemoirPayload | null
export function parseMemoir(value: unknown): Memoir | null
/** True when a record has a `sealed` key or a top-level `sealedUntil` key. */
export function carriesSeal(value: unknown): boolean
/** True when a record has a `sealed` key, or a `sealedUntil` key that is not a real day. A real day is read normally. */
export function carriesUnreadableSeal(value: unknown): boolean
export function parseMemoirList(value: unknown): Memoir[]
export function parsePortableMemoirArchive(bytes: ArrayBuffer | Uint8Array): PortableMemoirResult
export function parseRewriteText(value: unknown): string | null
export function renderMemoirDiagnosticsJson(memoir: Memoir): string
export function renderMemoirArticle(
  memoir: Memoir,
  options?: { includeStamp?: boolean; themePalette?: Partial<HtmlDayPalette>; headingLevel?: number },
): string
export function renderMemoirPageStyles(themePalette?: Partial<HtmlDayPalette>, extraCss?: string): string
export function renderMemoirHtml(
  memoir: Memoir,
  options?: { includeStamp?: boolean; themePalette?: HtmlThemeOverride },
): string
