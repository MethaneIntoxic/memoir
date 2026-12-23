import { memo, useEffect, useId, useRef, useState, type ChangeEvent, type CSSProperties, type DragEvent, type KeyboardEvent, type ReactNode } from 'react'
import { MAX_CLIENT_ASSETS, MIN_STORY_PHOTOS } from '../assets.ts'
import { dayColourVars, type DayColour } from '../day-colour.ts'
import { latestDay } from '../day-date.ts'
import { hasSystemModifier, isComposingKey, isNamedKey } from '../keys.ts'
import type { ComposeGenerationProgress } from '../generation.ts'
import { buildMusicTrackFromInput, detectMusicLink, readAudioFileAsTrack } from '../music.ts'
import { MAX_OWN_WORDS_LENGTH } from '../own-words.ts'
import type { Asset, MemoirMusicTrack, Tone } from '../types.ts'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BackIcon,
  XIcon,
} from './icons.tsx'
import { useDayColour } from './useDayColour.ts'

const toneOptions: Array<{ value: Tone; label: string; sample: string }> = [
  { value: 'romantic', label: 'Romantic', sample: 'The light went gold, and so did everything else.' },
  { value: 'playful', label: 'Playful', sample: 'Two coffees, one wrong turn, zero regrets.' },
  { value: 'diary', label: 'Diary', sample: "I didn't take many pictures, but I want to remember this." },
  { value: 'editorial', label: 'Editorial', sample: 'A city, an afternoon, and the quiet between trains.' },
]

type ComposeScreenProps = {
  assets: Asset[]
  tone: Tone
  notes: string
  /** The person's own line about the day. Kept on the memoir; never sent to the AI. */
  ownWords: string
  musicCue: string
  musicTrack: MemoirMusicTrack | null
  /** The day the memoir is about, as shown in the date field (YYYY-MM-DD, or '' while it is being typed). */
  dayDate: string
  /** Why the date cannot be used, or null. */
  dayDateError: string | null
  apiBase: string
  /** Plain-language note when the writing model is degraded or unavailable; null when fine. */
  runtimeNote: string | null
  showAdvancedRuntimeSettings: boolean
  isGenerating: boolean
  generationProgress: ComposeGenerationProgress
  /** The daily limit meter, shown by the main button. Nothing when the usage is unknown. */
  usageSlot?: ReactNode
  /** True when the daily limit says no memoir can be written now. Unknown usage never blocks. */
  writeBlocked?: boolean
  onBack: () => void
  onFiles: (event: ChangeEvent<HTMLInputElement>) => void
  onDropFiles: (files: File[]) => void
  onRemoveAsset: (assetId: string) => void
  onMoveAsset: (assetId: string, direction: -1 | 1) => void
  onReorderAsset: (fromIndex: number, toIndex: number) => void
  onToneChange: (tone: Tone) => void
  onNotesChange: (notes: string) => void
  onOwnWordsChange: (ownWords: string) => void
  onMusicCueChange: (musicCue: string) => void
  onMusicTrackChange: (track: MemoirMusicTrack | null) => void
  /** The person set the date by hand; null puts the automatic date back. */
  onDayDateChange: (day: string | null) => void
  onApiBaseChange: (apiBase: string) => void
  onGenerate: () => void
  /** Opens the Editor with these photos and no text. Needs one photo, no writing model and no connection. */
  onWriteMyself: () => void
  onCancel: () => void
  onToast?: (message: string, isError?: boolean) => void
}

const PhotoTile = memo(function PhotoTile({
  asset, index, total, isGenerating, isDragOver, onMoveAsset, onRemoveAsset, onDragStart, onDragEnter, onDrop, onDragEnd,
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
      className={`compose-photo-tile${isDragOver ? ' is-drag-over' : ''}`}
      draggable={!isGenerating}
      onDragStart={() => onDragStart(index)}
      onDragEnter={() => onDragEnter(index)}
      onDragOver={(event) => event.preventDefault()}
      onDrop={(event) => { event.preventDefault(); onDrop(index) }}
      onDragEnd={onDragEnd}
    >
      <img className="photo" src={asset.dataUrl} alt={asset.name} decoding="async" />
      <figcaption>{index + 1}</figcaption>
      <div className="compose-photo-actions" role="group" aria-label={`Actions for ${asset.name}`}>
        <button type="button" className="icon-btn" onClick={() => onMoveAsset(asset.id, -1)} disabled={isGenerating || index === 0} aria-label={`Move ${asset.name} earlier`}><ArrowLeftIcon aria-hidden="true" /></button>
        <button type="button" className="icon-btn" onClick={() => onMoveAsset(asset.id, 1)} disabled={isGenerating || index === total - 1} aria-label={`Move ${asset.name} later`}><ArrowRightIcon aria-hidden="true" /></button>
        <button type="button" className="icon-btn" onClick={() => onRemoveAsset(asset.id)} disabled={isGenerating} aria-label={`Remove ${asset.name}`}><XIcon aria-hidden="true" /></button>
      </div>
    </figure>
  )
})

function PhotoGrid({
  assets, isGenerating, onRemoveAsset, onMoveAsset, onReorderAsset, onOpenPicker,
}: Pick<ComposeScreenProps, 'assets' | 'isGenerating' | 'onRemoveAsset' | 'onMoveAsset' | 'onReorderAsset'> & { onOpenPicker: () => void }) {
  const [dragIndex, setDragIndex] = useState<number | null>(null)
  const [overIndex, setOverIndex] = useState<number | null>(null)
  return (
    <div className="compose-photo-grid" role="group" aria-label={`${assets.length} selected photos`}>
      {assets.map((asset, index) => (
        <PhotoTile
          key={asset.id} asset={asset} index={index} total={assets.length} isGenerating={isGenerating}
          isDragOver={overIndex === index && dragIndex !== null && dragIndex !== index}
          onMoveAsset={onMoveAsset} onRemoveAsset={onRemoveAsset} onDragStart={setDragIndex} onDragEnter={setOverIndex}
          onDrop={(targetIndex) => { if (dragIndex !== null && dragIndex !== targetIndex) onReorderAsset(dragIndex, targetIndex); setDragIndex(null); setOverIndex(null) }}
          onDragEnd={() => { setDragIndex(null); setOverIndex(null) }}
        />
      ))}
      {assets.length < MAX_CLIENT_ASSETS ? (
        <button type="button" className="compose-add-tile" onClick={onOpenPicker} disabled={isGenerating}>
          Add more
        </button>
      ) : null}
    </div>
  )
}

const progressStageLabels = new Map([
  ['queued', 'Getting started'],
  ['asset-analysis', 'Looking at your photos'],
  ['memoir-draft', 'Writing your story'],
])

function ProgressView({
  assets, colour, generationProgress, onCancel,
}: Pick<ComposeScreenProps, 'assets' | 'generationProgress' | 'onCancel'> & { colour: DayColour }) {
  return (
    <section className="day compose-progress" style={dayColourVars(colour) as CSSProperties}>
      <h2>Writing your story</h2>
      <div className="compose-progress-photos" role="group" aria-label="Your photos in story order">
        {assets.map((asset) => <img key={asset.id} className="photo" src={asset.dataUrl} alt={asset.name} />)}
      </div>
      <label className="sr-only" htmlFor="compose-progress-meter">Writing progress</label>
      <progress id="compose-progress-meter" max={100} value={generationProgress.progressPct} />
      <p className="hint" role="status">{progressStageLabels.get(generationProgress.stage) ?? generationProgress.label}</p>
      <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
    </section>
  )
}

export function ComposeScreen(props: ComposeScreenProps) {
  const {
    assets, tone, notes, ownWords, musicCue, musicTrack, dayDate, dayDateError, apiBase, runtimeNote, showAdvancedRuntimeSettings,
    isGenerating, generationProgress, usageSlot, writeBlocked = false, onBack, onFiles, onDropFiles, onRemoveAsset, onMoveAsset,
    onReorderAsset, onToneChange, onNotesChange, onOwnWordsChange, onMusicCueChange, onMusicTrackChange, onDayDateChange,
    onApiBaseChange, onGenerate, onWriteMyself, onCancel, onToast,
  } = props
  const dayErrorId = useId()
  const fileInputRef = useRef<HTMLInputElement>(null)
  const voiceRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [audioError, setAudioError] = useState('')
  const [isSongOpen, setIsSongOpen] = useState(Boolean(musicCue || musicTrack))
  const selectedCount = assets.length
  const missingPhotoCount = Math.max(0, MIN_STORY_PHOTOS - selectedCount)
  const colour = useDayColour(assets)
  const isWriting = generationProgress.status === 'running' || isGenerating
  const isFailed = generationProgress.status === 'failed'

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isWriting) return
      const imageFiles = Array.from(event.clipboardData?.items || [])
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null)
      if (imageFiles.length) { event.preventDefault(); onDropFiles(imageFiles) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [isWriting, onDropFiles])

  function handleZoneDragOver(event: DragEvent<HTMLElement>) {
    if (event.dataTransfer.types.includes('Files')) {
      event.preventDefault()
      if (!isWriting) setIsDraggingFiles(true)
    }
  }
  function handleZoneDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.files?.length) { setIsDraggingFiles(false); return }
    event.preventDefault(); setIsDraggingFiles(false)
    if (!isWriting) {
      const files = Array.from(event.dataTransfer.files).filter((file) => file.type.startsWith('image/'))
      if (files.length) onDropFiles(files)
    }
  }
  function handleMusicInput(value: string) {
    setAudioError(''); onMusicCueChange(value)
    const detected = detectMusicLink(value)
    if (detected && musicTrack?.kind !== 'audio') onMusicTrackChange(buildMusicTrackFromInput(value))
    else if (!detected && musicTrack?.kind === 'link') onMusicTrackChange(null)
  }
  function removeMusicTrack() {
    if (musicTrack?.kind === 'link' || musicCue === musicTrack?.name) {
      onMusicCueChange('')
    }
    onMusicTrackChange(null)
  }
  async function handleAudioFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setAudioError('')
    try {
      const track = await readAudioFileAsTrack(file)
      onMusicTrackChange(track)
      if (!musicCue.trim()) onMusicCueChange(track.name)
      onToast?.(`Attached audio: ${track.name}`)
    } catch (error) { setAudioError(error instanceof Error ? error.message : 'Could not attach that audio file.') }
  }
  function handleVoiceKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const key = event.nativeEvent
    if (isComposingKey(key) || hasSystemModifier(key)) return
    const next = isNamedKey(key, 'ArrowRight') || isNamedKey(key, 'ArrowDown') ? (index + 1) % toneOptions.length
      : isNamedKey(key, 'ArrowLeft') || isNamedKey(key, 'ArrowUp') ? (index - 1 + toneOptions.length) % toneOptions.length : -1
    if (next >= 0) { event.preventDefault(); onToneChange(toneOptions[next].value); voiceRefs.current[next]?.focus() }
  }

  const actionLabel = selectedCount === 0 ? 'Add 3 photos to start'
    : missingPhotoCount > 0 ? `Add ${missingPhotoCount} more photo${missingPhotoCount === 1 ? '' : 's'}` : 'Write my story'

  return (
    <section
      className="screen is-read compose-screen"
      onDragOver={handleZoneDragOver}
      onDragLeave={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node)) setIsDraggingFiles(false)
      }}
      onDrop={handleZoneDrop}
    >
      <header className="compose-header">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}>
          <BackIcon aria-hidden="true" />
          Library
        </button>
        <h1 className="screen-title">New memoir</h1>
      </header>

      {isWriting ? (
        <ProgressView assets={assets} colour={colour} generationProgress={generationProgress} onCancel={onCancel} />
      ) : (
        <>
          {isFailed ? (
            <div className="compose-failure">
              <div role="alert">
                <strong>We couldn't write this one.</strong>
                <p>{generationProgress.label}</p>
              </div>
              <button type="button" className="btn btn-secondary btn-sm" onClick={onGenerate} disabled={missingPhotoCount > 0 || writeBlocked}>
                Try again
              </button>
            </div>
          ) : null}
          <ol className="compose-steps" role="list">
            <li>
              <section className="day compose-step" style={selectedCount ? dayColourVars(colour) as CSSProperties : undefined}>
                <div className="compose-step-heading">
                  <span className="compose-step-number" aria-hidden="true">1</span>
                  <h2>Photos</h2>
                </div>
                <input
                  ref={fileInputRef}
                  className="sr-only"
                  type="file"
                  accept="image/*"
                  multiple
                  tabIndex={-1}
                  onChange={onFiles}
                  disabled={isGenerating || selectedCount >= MAX_CLIENT_ASSETS}
                  aria-label="Choose photos"
                />
                {selectedCount ? (
                  <div className={`compose-photos${isDraggingFiles ? ' is-dragging' : ''}`}>
                    <PhotoGrid
                      assets={assets}
                      isGenerating={isGenerating}
                      onRemoveAsset={onRemoveAsset}
                      onMoveAsset={onMoveAsset}
                      onReorderAsset={onReorderAsset}
                      onOpenPicker={() => fileInputRef.current?.click()}
                    />
                    {colour.swatches.length ? (
                      <div className="compose-day-strip" aria-hidden="true">
                        {colour.swatches.map((swatch, index) => (
                          <span key={`${swatch}-${index}`} style={{ backgroundColor: swatch }} />
                        ))}
                      </div>
                    ) : null}
                    <p className="label compose-photo-count">{selectedCount} of {MAX_CLIENT_ASSETS}, in story order</p>
                  </div>
                ) : (
                  <button
                    type="button"
                    className={`compose-dropzone${isDraggingFiles ? ' is-dragging' : ''}`}
                    onClick={() => fileInputRef.current?.click()}
                    disabled={isGenerating}
                  >
                    <strong>Choose up to {MAX_CLIENT_ASSETS} photos</strong>
                    <span className="hint">or drop them here</span>
                  </button>
                )}
                <label className="field compose-date">
                  <span className="field-label">Date</span>
                  <input
                    className="input"
                    type="date"
                    value={dayDate}
                    min="1900-01-01"
                    max={latestDay()}
                    disabled={isGenerating}
                    aria-invalid={dayDateError ? true : undefined}
                    aria-describedby={dayDateError ? dayErrorId : undefined}
                    onChange={(event) => onDayDateChange(event.target.value)}
                    onBlur={(event) => { if (!event.target.value) onDayDateChange(null) }}
                  />
                </label>
                {dayDateError ? <p className="field-error" role="alert" id={dayErrorId}>{dayDateError}</p> : null}
              </section>
            </li>
            <li>
              <section className="compose-step">
                <div className="compose-step-heading">
                  <span className="compose-step-number" aria-hidden="true">2</span>
                  <h2 id="compose-voice-heading">Voice</h2>
                </div>
                <div className="compose-voices" role="radiogroup" aria-labelledby="compose-voice-heading">
                  {toneOptions.map((option, index) => (
                    <button
                      key={option.value}
                      ref={(node) => { voiceRefs.current[index] = node }}
                      type="button"
                      role="radio"
                      aria-checked={option.value === tone}
                      tabIndex={option.value === tone ? 0 : -1}
                      className="choice"
                      onClick={() => onToneChange(option.value)}
                      onKeyDown={(event) => handleVoiceKeyDown(event, index)}
                    >
                      <strong>{option.label}</strong>
                      <span>{option.sample}</span>
                    </button>
                  ))}
                </div>
              </section>
            </li>
            <li>
              <section className="compose-step">
                <div className="compose-step-heading">
                  <span className="compose-step-number" aria-hidden="true">3</span>
                  <h2>Details</h2>
                  <span className="label"><span aria-hidden="true">· </span>optional</span>
                </div>
                <label className="field">
                  <span className="field-label">Anything the photos don't show?</span>
                  <textarea
                    className="textarea"
                    value={notes}
                    onChange={(event) => onNotesChange(event.target.value)}
                    rows={3}
                    placeholder="Names, places, what happened in between"
                  />
                </label>
                <label className="field">
                  <span className="field-label">In your own words</span>
                  <textarea
                    className="textarea"
                    value={ownWords}
                    onChange={(event) => onOwnWordsChange(event.target.value)}
                    rows={2}
                    maxLength={MAX_OWN_WORDS_LENGTH}
                    placeholder="What do you want to remember about this day?"
                  />
                </label>
                <details className="compose-song" open={isSongOpen} onToggle={(event) => setIsSongOpen(event.currentTarget.open)}>
                  <summary>Add a song</summary>
                  <div className="compose-song-content">
                    <label className="field">
                      <span className="field-label">Song</span>
                      <input
                        className="input"
                        value={musicCue}
                        onChange={(event) => handleMusicInput(event.target.value)}
                        placeholder="Song title, or a Spotify, Apple Music or YouTube link"
                        disabled={isGenerating}
                      />
                    </label>
                    <label className="btn btn-secondary file-btn">
                      Attach an audio file
                      <input type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg" onChange={(event) => void handleAudioFileChange(event)} disabled={isGenerating} />
                    </label>
                    {audioError ? <p className="field-error" role="alert">{audioError}</p> : null}
                    {musicTrack ? (
                      <div className="compose-song-track">
                        <div className="row">
                          <span>{musicTrack.kind === 'link' ? `Linked from ${musicTrack.name}` : musicTrack.name}</span>
                          <button type="button" className="btn btn-quiet" onClick={removeMusicTrack}>Remove</button>
                        </div>
                        {musicTrack.kind === 'audio' ? (
                          <audio controls preload="metadata" src={musicTrack.dataUrl} aria-label={musicTrack.name} />
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                </details>
              </section>
            </li>
          </ol>
        </>
      )}
      {showAdvancedRuntimeSettings ? (
        <details className="compose-developer-settings">
          <summary>Developer: API base</summary>
          <label className="field">
            <span className="field-label">API base</span>
            <input className="input" value={apiBase} onChange={(event) => onApiBaseChange(event.target.value)} placeholder="/api or http://127.0.0.1:8787/api" />
          </label>
        </details>
      ) : null}
      {isWriting ? null : (
        <div className="compose-actions">
          {generationProgress.status === 'cancelled' ? <p className="hint" role="status">Cancelled.</p> : null}
          {runtimeNote ? <p className="hint compose-runtime-note">{runtimeNote}</p> : null}
          {usageSlot}
          <button type="button" className="btn btn-primary btn-lg compose-submit" onClick={onGenerate} disabled={missingPhotoCount > 0 || isGenerating || dayDateError !== null || writeBlocked}>
            {actionLabel}
          </button>
          <button type="button" className="btn btn-secondary btn-lg compose-submit" onClick={onWriteMyself} disabled={selectedCount === 0 || isGenerating || dayDateError !== null}>
            Write it myself
          </button>
        </div>
      )}
    </section>
  )
}
