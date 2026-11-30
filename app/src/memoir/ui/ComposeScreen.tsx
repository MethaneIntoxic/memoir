import { memo, useEffect, useRef, useState, type ChangeEvent, type DragEvent } from 'react'
import { MAX_CLIENT_ASSETS, MAX_VISION_ASSETS } from '../assets.ts'
import {
  composeGenerationStages,
  getComposeStageState,
  type ComposeGenerationProgress,
} from '../generation.ts'
import { buildMusicTrackFromInput, detectMusicLink, readAudioFileAsTrack } from '../music.ts'
import type { ChromaThemeTokens } from '../palette.ts'
import type { Asset, MemoirMusicTrack, Theme, Tone } from '../types.ts'
import {
  ArrowLeftIcon,
  CheckIcon,
  ImageIcon,
  MusicIcon,
  PaletteIcon,
  SparkleIcon,
  TrashIcon,
  UploadIcon,
  XIcon,
} from './icons.tsx'

const toneOptions: Array<{ value: Tone; label: string; hint: string }> = [
  { value: 'romantic', label: 'Romantic', hint: 'soft golden glow' },
  { value: 'playful', label: 'Playful', hint: 'bright little turns' },
  { value: 'diary', label: 'Diary', hint: 'private and close' },
  { value: 'editorial', label: 'Editorial', hint: 'polished zine' },
]

const storyPromptChips = [
  'Golden hour walk & iced coffee',
  'Rainy evening noodles & neon',
  'Spontaneous coastal detour',
  'Slow Sunday at home',
]

type ComposeScreenProps = {
  assets: Asset[]
  daySwatches: string[]
  chromaTokens: ChromaThemeTokens
  accentColor?: string
  tone: Tone
  theme: Theme
  notes: string
  musicCue: string
  musicTrack: MemoirMusicTrack | null
  apiBase: string
  showAdvancedRuntimeSettings: boolean
  isGenerating: boolean
  generationProgress: ComposeGenerationProgress
  onFiles: (event: ChangeEvent<HTMLInputElement>) => void
  onDropFiles: (files: File[]) => void
  onRemoveAsset: (assetId: string) => void
  onMoveAsset: (assetId: string, direction: -1 | 1) => void
  onReorderAsset: (fromIndex: number, toIndex: number) => void
  onToneChange: (tone: Tone) => void
  onThemeChange: (theme: Theme) => void
  onAccentColorChange: (hex: string) => void
  onNotesChange: (notes: string) => void
  onMusicCueChange: (musicCue: string) => void
  onMusicTrackChange: (track: MemoirMusicTrack | null) => void
  onApiBaseChange: (apiBase: string) => void
  onGenerate: () => void
  onCancel: () => void
  onToast?: (message: string) => void
}

const PhotoTile = memo(function PhotoTile({
  asset,
  index,
  total,
  isGenerating,
  isDragOver,
  onMoveAsset,
  onRemoveAsset,
  onDragStart,
  onDragEnter,
  onDrop,
  onDragEnd,
}: {
  asset: Asset
  index: number
  total: number
  isGenerating: boolean
  isDragOver: boolean
  onMoveAsset: (assetId: string, direction: -1 | 1) => void
  onRemoveAsset: (assetId: string) => void
  onDragStart: (index: number) => void
  onDragEnter: (index: number) => void
  onDrop: (index: number) => void
  onDragEnd: () => void
}) {
  return (
    <figure
      className={isDragOver ? 'photo-tile is-drag-over' : 'photo-tile'}
      draggable={!isGenerating}
      onDragStart={() => onDragStart(index)}
      onDragEnter={() => onDragEnter(index)}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => {
        event.preventDefault()
        onDrop(index)
      }}
      onDragEnd={onDragEnd}
    >
      <img src={asset.dataUrl} alt={asset.name} decoding="async" />
      <figcaption>{index + 1}</figcaption>
      <div className="photo-tile-actions" aria-label={`Reorder or remove ${asset.name}`}>
        <button
          type="button"
          onClick={() => onMoveAsset(asset.id, -1)}
          disabled={isGenerating || index === 0}
          aria-label={`Move ${asset.name} earlier`}
        >
          <ArrowLeftIcon />
        </button>
        <button
          type="button"
          onClick={() => onMoveAsset(asset.id, 1)}
          disabled={isGenerating || index === total - 1}
          aria-label={`Move ${asset.name} later`}
        >
          <ArrowLeftIcon className="move-later-icon" />
        </button>
        <button
          type="button"
          className="remove-photo"
          onClick={() => onRemoveAsset(asset.id)}
          disabled={isGenerating}
          aria-label={`Remove ${asset.name}`}
        >
          <TrashIcon />
        </button>
      </div>
    </figure>
  )
})

function PhotoStrip({
  assets,
  isGenerating,
  onRemoveAsset,
  onMoveAsset,
  onReorderAsset,
  onOpenPicker,
}: Pick<ComposeScreenProps, 'assets' | 'isGenerating' | 'onRemoveAsset' | 'onMoveAsset' | 'onReorderAsset'> & {
  onOpenPicker: () => void
}) {
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)

  if (!assets.length) {
    return (
      <div
        className="photo-strip is-empty"
        role="button"
        tabIndex={0}
        aria-label="No photos selected. Click or drop photos here."
        onClick={onOpenPicker}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault()
            onOpenPicker()
          }
        }}
      >
        <ImageIcon />
        <p>Drop 3 to 10 photos onto the light table, paste from clipboard, or tap to choose.</p>
        <span className="dropzone-hint">Drag to reorder · Auto Color DNA extraction</span>
      </div>
    )
  }

  return (
    <div className="photo-strip" aria-label={`${assets.length} selected photos`}>
      {assets.map((asset, index) => (
        <PhotoTile
          key={asset.id}
          asset={asset}
          index={index}
          total={assets.length}
          isGenerating={isGenerating}
          isDragOver={overIndex === index && dragIndex !== null && dragIndex !== index}
          onMoveAsset={onMoveAsset}
          onRemoveAsset={onRemoveAsset}
          onDragStart={setDragIndex}
          onDragEnter={setOverIndex}
          onDrop={(targetIndex) => {
            if (dragIndex !== null && dragIndex !== targetIndex) {
              onReorderAsset(dragIndex, targetIndex)
            }
            setDragIndex(null)
            setOverIndex(null)
          }}
          onDragEnd={() => {
            setDragIndex(null)
            setOverIndex(null)
          }}
        />
      ))}
    </div>
  )
}

function ProgressPanel({
  generationProgress,
  assets,
}: Pick<ComposeScreenProps, 'generationProgress' | 'assets'>) {
  if (generationProgress.status === 'idle') {
    return null
  }

  return (
    <section
      className={`progress-panel is-${generationProgress.status}`}
      aria-live="polite"
      role={generationProgress.status === 'failed' ? 'alert' : 'status'}
    >
      <div className="progress-header">
        <div>
          <p className="eyebrow">Developing roll</p>
          <h3>{generationProgress.label}</h3>
        </div>
        <p className="progress-percent">{generationProgress.progressPct}%</p>
      </div>
      <label className="sr-only" htmlFor="compose-generation-progress">
        Memoir generation progress
      </label>
      <progress
        id="compose-generation-progress"
        className="progress-meter"
        max={100}
        value={generationProgress.progressPct}
      >
        {generationProgress.progressPct}%
      </progress>
      {generationProgress.status === 'running' && assets.length > 0 ? (
        <div className="developing-filmstrip" aria-hidden="true">
          {assets.slice(0, 8).map((asset, index) => (
            <span
              key={asset.id}
              className="developing-thumb"
              style={{ animationDelay: `${index * 160}ms` }}
            >
              <img src={asset.dataUrl} alt="" />
            </span>
          ))}
        </div>
      ) : null}
      {generationProgress.mode === 'jobs' ? (
        <ol className="progress-stage-list">
          {composeGenerationStages.map((jobStage) => {
            const state = getComposeStageState(generationProgress, jobStage.key)

            return (
              <li key={jobStage.key} className={`progress-stage is-${state}`}>
                <CheckIcon />
                <span>{jobStage.label}</span>
              </li>
            )
          })}
        </ol>
      ) : (
        <p className="progress-note">Drafting through the direct local route.</p>
      )}
    </section>
  )
}

export function ComposeScreen({
  assets,
  daySwatches,
  chromaTokens,
  accentColor,
  tone,
  theme,
  notes,
  musicCue,
  musicTrack,
  apiBase,
  showAdvancedRuntimeSettings,
  isGenerating,
  generationProgress,
  onFiles,
  onDropFiles,
  onRemoveAsset,
  onMoveAsset,
  onReorderAsset,
  onToneChange,
  onThemeChange,
  onAccentColorChange,
  onNotesChange,
  onMusicCueChange,
  onMusicTrackChange,
  onApiBaseChange,
  onGenerate,
  onCancel,
  onToast,
}: ComposeScreenProps) {
  const fileInputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [audioError, setAudioError] = useState('')

  const selectedCount = assets.length
  const missingPhotoCount = Math.max(0, 3 - selectedCount)
  const generateLabel = isGenerating
    ? 'Developing story...'
    : missingPhotoCount > 0
      ? `Add ${missingPhotoCount} more photo${missingPhotoCount === 1 ? '' : 's'}`
      : `Develop story from ${selectedCount} photos`

  const visibleSwatches = assets.length > 0 ? daySwatches : []

  const themeOptions: Array<{ value: Theme; label: string; hint: string; dots: [string, string, string] }> = [
    { value: 'soft-archive', label: 'Riso paper', hint: 'newsprint & vermilion', dots: ['#f4f0e8', '#151311', '#c43627'] },
    { value: 'noir-journal', label: 'Carbon lab', hint: 'darkroom & safelight', dots: ['#0f0f0d', '#ebe5d9', '#e45c33'] },
    { value: 'film-notes', label: 'Cyanotype', hint: 'blueprint & ochre', dots: ['#edf1f5', '#0f2342', '#b8661e'] },
    {
      value: 'photo-chroma',
      label: 'Roll chroma',
      hint: assets.length ? 'matched to roll' : 'from your photos',
      dots: chromaTokens.previewDots,
    },
  ]

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isGenerating) return
      const items = Array.from(event.clipboardData?.items || [])
      const imageFiles = items
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null)
      if (imageFiles.length > 0) {
        event.preventDefault()
        onDropFiles(imageFiles)
      }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [isGenerating, onDropFiles])

  function handleZoneDragOver(event: DragEvent<HTMLDivElement>) {
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault()
      setIsDraggingFiles(true)
    }
  }

  function handleZoneDrop(event: DragEvent<HTMLDivElement>) {
    if (!event.dataTransfer.files?.length) {
      setIsDraggingFiles(false)
      return
    }
    event.preventDefault()
    setIsDraggingFiles(false)
    if (!isGenerating) {
      const files = Array.from(event.dataTransfer.files).filter((file) => file.type.startsWith('image/'))
      if (files.length) {
        onDropFiles(files)
      }
    }
  }

  function handleSwatchClick(hex: string) {
    if (theme === 'photo-chroma') {
      onAccentColorChange(hex)
      onToast?.(`Roll chroma tinted to ${hex.toUpperCase()}`)
      return
    }
    if (navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(hex).catch(() => {})
    }
    onToast?.(`Copied ${hex.toUpperCase()}`)
  }

  function handleMusicInput(value: string) {
    setAudioError('')
    onMusicCueChange(value)
    const detected = detectMusicLink(value)
    if (detected && musicTrack?.kind !== 'audio') {
      onMusicTrackChange(buildMusicTrackFromInput(value))
    } else if (!detected && musicTrack?.kind === 'link') {
      onMusicTrackChange(null)
    }
  }

  async function handleAudioFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setAudioError('')
    try {
      const track = await readAudioFileAsTrack(file)
      onMusicTrackChange(track)
      if (!musicCue.trim()) {
        onMusicCueChange(track.name)
      }
      onToast?.(`Attached audio: ${track.name}`)
    } catch (error) {
      setAudioError(error instanceof Error ? error.message : 'Could not attach that audio file.')
    }
  }

  return (
    <section className="screen compose-screen">
      <div className="compose-hero">
        <div>
          <p className="eyebrow">Light table</p>
          <h2>Select the day</h2>
          <p>Drop, paste, or choose 3 to {MAX_CLIENT_ASSETS} frames. Drag thumbnails to set the story rhythm.</p>
        </div>
        <label
          className={`primary-button file-action${selectedCount >= MAX_CLIENT_ASSETS || isGenerating ? ' is-disabled' : ''}`}
          aria-disabled={selectedCount >= MAX_CLIENT_ASSETS || isGenerating}
        >
          <UploadIcon />
          <span>
            {selectedCount >= MAX_CLIENT_ASSETS
              ? '10-photo limit reached'
              : selectedCount
                ? `Add photos (${selectedCount}/${MAX_CLIENT_ASSETS})`
                : 'Choose photos'}
          </span>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={onFiles}
            disabled={selectedCount >= MAX_CLIENT_ASSETS || isGenerating}
          />
        </label>
      </div>

      <div
        className={isDraggingFiles ? 'photo-dropzone is-dragging' : 'photo-dropzone'}
        onDragOver={handleZoneDragOver}
        onDragLeave={() => setIsDraggingFiles(false)}
        onDrop={handleZoneDrop}
      >
        <PhotoStrip
          assets={assets}
          isGenerating={isGenerating}
          onRemoveAsset={onRemoveAsset}
          onMoveAsset={onMoveAsset}
          onReorderAsset={onReorderAsset}
          onOpenPicker={() => fileInputRef.current?.click()}
        />
      </div>

      {visibleSwatches.length > 0 ? (
        <div className="color-dna-bar" aria-label="Extracted day color palette">
          <div className="color-dna-head">
            <span className="color-dna-label">
              Day Pigment Strip · {theme === 'photo-chroma' ? 'Tap swatch to tint UI' : 'Color DNA'}
            </span>
            <button
              type="button"
              className={theme === 'photo-chroma' ? 'pill-button is-active chroma-quick-btn' : 'pill-button chroma-quick-btn'}
              onClick={() => onThemeChange('photo-chroma')}
            >
              <PaletteIcon />
              <span>{theme === 'photo-chroma' ? 'Roll chroma active' : 'Match UI to roll'}</span>
            </button>
          </div>
          <div className="color-dna-swatches">
            {visibleSwatches.map((hex) => {
              const isSelected =
                theme === 'photo-chroma' &&
                (accentColor ? accentColor.toLowerCase() === hex.toLowerCase() : chromaTokens.leadHex.toLowerCase() === hex.toLowerCase())
              return (
                <button
                  key={hex}
                  type="button"
                  className={isSelected ? 'swatch-chip is-selected' : 'swatch-chip'}
                  onClick={() => handleSwatchClick(hex)}
                  title={theme === 'photo-chroma' ? `Tint memoir with ${hex}` : `Copy ${hex}`}
                >
                  <span className="swatch-dot" style={{ backgroundColor: hex }} />
                  <span>{hex.toUpperCase()}</span>
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      <div className="compose-grid">
        <section className="compose-panel">
          <div className="panel-heading">
            <SparkleIcon />
            <div>
              <h3>Story studio</h3>
              <p>
                {selectedCount
                  ? `${selectedCount} selected. All ${Math.min(selectedCount, MAX_VISION_ASSETS)} frames are read in order alongside your personal note.`
                  : 'Pick your voice, film stock, and optional note or song before developing.'}
              </p>
            </div>
          </div>

          <div className="tone-row" role="group" aria-label="Memoir tone">
            {toneOptions.map((option) => (
              <button
                key={option.value}
                type="button"
                className={option.value === tone ? 'tone-button is-active' : 'tone-button'}
                onClick={() => onToneChange(option.value)}
              >
                <strong>{option.label}</strong>
                <span>{option.hint}</span>
              </button>
            ))}
          </div>

          <div className="field-label">
            <span>
              <PaletteIcon />
              Film stock &amp; visual mood
            </span>
            <div className="theme-row theme-row-4" role="group" aria-label="Visual film stock">
              {themeOptions.map((option) => (
                <button
                  key={option.value}
                  type="button"
                  className={option.value === theme ? 'tone-button is-active' : 'tone-button'}
                  onClick={() => onThemeChange(option.value)}
                >
                  <span className="theme-swatch-dots" aria-hidden="true">
                    {option.dots.map((dot, idx) => (
                      <i key={`${option.value}-${idx}-${dot}`} style={{ backgroundColor: dot }} />
                    ))}
                  </span>
                  <strong>{option.label}</strong>
                  <span>{option.hint}</span>
                </button>
              ))}
            </div>
          </div>

          <label className="field-label">
            <span>Personal note (woven into story &amp; shown on memoir)</span>
            <textarea
              value={notes}
              onChange={(event) => onNotesChange(event.target.value)}
              rows={3}
              placeholder="Who were you with, where did you go, or what tiny moment should the captions remember?"
            />
          </label>

          <div className="prompt-chip-row" aria-label="Quick story inspiration">
            {storyPromptChips.map((chip) => (
              <button
                key={chip}
                type="button"
                className="prompt-chip"
                onClick={() => onNotesChange(notes.trim() ? `${notes.trim()} — ${chip.toLowerCase()}` : chip)}
              >
                + {chip}
              </button>
            ))}
          </div>

          <div className="field-label soundtrack-field">
            <span>
              <MusicIcon />
              Soundtrack (attach song file or paste Spotify / Apple Music / YouTube link)
            </span>
            <div className="soundtrack-input-row">
              <input
                value={musicCue}
                onChange={(event) => handleMusicInput(event.target.value)}
                placeholder="Song title, or paste a Spotify / YouTube / Apple Music link"
                disabled={isGenerating}
              />
              <label className={`soft-button compact-button file-action${isGenerating ? ' is-disabled' : ''}`}>
                <UploadIcon />
                <span>{musicTrack?.kind === 'audio' ? 'Swap MP3' : 'Attach audio'}</span>
                <input
                  ref={audioInputRef}
                  type="file"
                  accept="audio/*,.mp3,.m4a,.wav,.ogg"
                  onChange={(event) => void handleAudioFileChange(event)}
                  disabled={isGenerating}
                />
              </label>
            </div>
            {audioError ? <p className="field-error" role="alert">{audioError}</p> : null}
            {musicTrack?.kind === 'audio' ? (
              <div className="soundtrack-attached-card">
                <div className="soundtrack-attached-head">
                  <span className="eyebrow">ATTACHED AUDIO · PLAYS IN READER, CINEMA &amp; REEL</span>
                  <button
                    type="button"
                    className="icon-button"
                    onClick={() => onMusicTrackChange(null)}
                    aria-label="Remove attached audio"
                    title="Remove audio clip"
                  >
                    <XIcon />
                  </button>
                </div>
                <audio controls preload="metadata" src={musicTrack.dataUrl} />
              </div>
            ) : musicTrack?.kind === 'link' ? (
              <div className="soundtrack-link-badge">
                <span>Linked {musicTrack.name} · Playable card in reader &amp; HTML zine</span>
                <button
                  type="button"
                  className="pill-button"
                  onClick={() => onMusicTrackChange(null)}
                >
                  Unlink
                </button>
              </div>
            ) : null}
          </div>
        </section>

        <aside className="compose-panel compose-summary">
          <h3>Roll summary</h3>
          <dl>
            <div>
              <dt>Frames</dt>
              <dd>{selectedCount}/{MAX_CLIENT_ASSETS}</dd>
            </div>
            <div>
              <dt>Voice</dt>
              <dd>{tone}</dd>
            </div>
            <div>
              <dt>Film stock</dt>
              <dd>{theme === 'photo-chroma' ? 'Roll chroma' : theme.replace('-', ' ')}</dd>
            </div>
            <div>
              <dt>Soundtrack</dt>
              <dd>
                {musicTrack?.kind === 'audio'
                  ? 'Audio clip attached'
                  : musicTrack?.kind === 'link'
                    ? musicTrack.name
                    : musicCue.trim()
                      ? 'Song cue set'
                      : 'Ambient tape'}
              </dd>
            </div>
          </dl>
          <button type="button" className="primary-button" onClick={onGenerate} disabled={selectedCount < 3 || isGenerating}>
            <SparkleIcon />
            <span>{generateLabel}</span>
          </button>
          {isGenerating ? (
            <button type="button" className="soft-button" onClick={onCancel}>
              Cancel
            </button>
          ) : null}
          {showAdvancedRuntimeSettings ? (
            <details className="advanced-panel">
              <summary>Developer AI route</summary>
              <label className="field-label">
                <span>API base</span>
                <input
                  value={apiBase}
                  onChange={(event) => onApiBaseChange(event.target.value)}
                  placeholder="/api or http://127.0.0.1:8787/api"
                />
              </label>
            </details>
          ) : null}
        </aside>
      </div>

      <ProgressPanel generationProgress={generationProgress} assets={assets} />
    </section>
  )
}
