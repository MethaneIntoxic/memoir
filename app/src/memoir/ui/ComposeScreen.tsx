import { memo, useEffect, useRef, useState, type ChangeEvent, type DragEvent, type KeyboardEvent } from 'react'
import { MAX_CLIENT_ASSETS, MAX_VISION_ASSETS } from '../assets.ts'
import type { ComposeGenerationProgress } from '../generation.ts'
import { buildMusicTrackFromInput, detectMusicLink, readAudioFileAsTrack } from '../music.ts'
import type { Asset, MemoirMusicTrack, Tone } from '../types.ts'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BackIcon,
  CheckIcon,
  ImageIcon,
  MusicIcon,
  PlusIcon,
  SparkleIcon,
  UploadIcon,
  XIcon,
} from './icons.tsx'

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
  musicCue: string
  musicTrack: MemoirMusicTrack | null
  apiBase: string
  /** Plain-language note when the writing model is degraded or unavailable; null when fine. */
  runtimeNote: string | null
  showAdvancedRuntimeSettings: boolean
  isGenerating: boolean
  generationProgress: ComposeGenerationProgress
  onBack: () => void
  onFiles: (event: ChangeEvent<HTMLInputElement>) => void
  onDropFiles: (files: File[]) => void
  onRemoveAsset: (assetId: string) => void
  onMoveAsset: (assetId: string, direction: -1 | 1) => void
  onReorderAsset: (fromIndex: number, toIndex: number) => void
  onToneChange: (tone: Tone) => void
  onNotesChange: (notes: string) => void
  onMusicCueChange: (musicCue: string) => void
  onMusicTrackChange: (track: MemoirMusicTrack | null) => void
  onApiBaseChange: (apiBase: string) => void
  onGenerate: () => void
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
      <div className="compose-photo-actions" aria-label={`Actions for ${asset.name}`}>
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
    <div className="compose-photo-grid" aria-label={`${assets.length} selected photos`}>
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
          <PlusIcon aria-hidden="true" /><span>Add more</span>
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

function ProgressView({ assets, generationProgress, onCancel }: Pick<ComposeScreenProps, 'assets' | 'generationProgress' | 'onCancel'>) {
  return (
    <div className="compose-progress" role="status" aria-live="polite">
      <h2>Writing your story</h2>
      <div className="compose-progress-photos" aria-label="Your photos in story order">
        {assets.map((asset, index) => <img key={asset.id} src={asset.dataUrl} alt={asset.name} style={{ animationDelay: `${index * 160}ms` }} />)}
      </div>
      <label className="sr-only" htmlFor="compose-progress-meter">Writing progress</label>
      <progress id="compose-progress-meter" max={100} value={generationProgress.progressPct} />
      <p className="hint">{progressStageLabels.get(generationProgress.stage) ?? generationProgress.label}</p>
      <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
    </div>
  )
}

export function ComposeScreen(props: ComposeScreenProps) {
  const {
    assets, tone, notes, musicCue, musicTrack, apiBase, runtimeNote, showAdvancedRuntimeSettings,
    isGenerating, generationProgress, onBack, onFiles, onDropFiles, onRemoveAsset, onMoveAsset,
    onReorderAsset, onToneChange, onNotesChange, onMusicCueChange, onMusicTrackChange,
    onApiBaseChange, onGenerate, onCancel, onToast,
  } = props
  const fileInputRef = useRef<HTMLInputElement>(null)
  const audioInputRef = useRef<HTMLInputElement>(null)
  const voiceRefs = useRef<Array<HTMLButtonElement | null>>([])
  const [isDraggingFiles, setIsDraggingFiles] = useState(false)
  const [audioError, setAudioError] = useState('')
  const [isSongOpen, setIsSongOpen] = useState(Boolean(musicCue || musicTrack))
  const selectedCount = assets.length
  const missingPhotoCount = Math.max(0, 3 - selectedCount)
  const isWriting = generationProgress.status === 'running' || isGenerating
  const isFailed = generationProgress.status === 'failed'

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (isGenerating) return
      const imageFiles = Array.from(event.clipboardData?.items || [])
        .filter((item) => item.type.startsWith('image/'))
        .map((item) => item.getAsFile())
        .filter((file): file is File => file !== null)
      if (imageFiles.length) { event.preventDefault(); onDropFiles(imageFiles) }
    }
    window.addEventListener('paste', onPaste)
    return () => window.removeEventListener('paste', onPaste)
  }, [isGenerating, onDropFiles])

  function handleZoneDragOver(event: DragEvent<HTMLElement>) {
    if (event.dataTransfer.types.includes('Files')) { event.preventDefault(); setIsDraggingFiles(true) }
  }
  function handleZoneDrop(event: DragEvent<HTMLElement>) {
    if (!event.dataTransfer.files?.length) { setIsDraggingFiles(false); return }
    event.preventDefault(); setIsDraggingFiles(false)
    if (!isGenerating) {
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
    const next = event.key === 'ArrowRight' || event.key === 'ArrowDown' ? (index + 1) % toneOptions.length
      : event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? (index - 1 + toneOptions.length) % toneOptions.length : -1
    if (next >= 0) { event.preventDefault(); onToneChange(toneOptions[next].value); voiceRefs.current[next]?.focus() }
  }

  const actionLabel = missingPhotoCount === 3 ? 'Add 3 photos to start'
    : missingPhotoCount > 0 ? `Add ${missingPhotoCount} more photo${missingPhotoCount === 1 ? '' : 's'}` : 'Write my story'

  return (
    <section className="screen is-read compose-screen" onDragOver={handleZoneDragOver} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setIsDraggingFiles(false) }} onDrop={handleZoneDrop}>
      <header className="compose-header">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}><BackIcon aria-hidden="true" />Library</button>
        <h1 className="screen-title">New memoir</h1>
        <p className="hint">Three steps. Only the photos are required.</p>
      </header>

      {isWriting ? <ProgressView assets={assets} generationProgress={generationProgress} onCancel={onCancel} /> : (
        <>
          <ol className={`compose-steps${isDraggingFiles ? ' is-dragging' : ''}`}>
            <li><section className="compose-step">
              <div className="compose-step-heading"><span aria-hidden="true">1</span><div><h2>Photos</h2><p className="hint">The order here is the order of the story.</p></div></div>
              <input ref={fileInputRef} className="sr-only" type="file" accept="image/*" multiple onChange={onFiles} disabled={isGenerating || selectedCount >= MAX_CLIENT_ASSETS} aria-label="Choose photos" />
              {!assets.length ? (
                <button type="button" className={`compose-dropzone${isDraggingFiles ? ' is-dragging' : ''}`} onClick={() => fileInputRef.current?.click()} disabled={isGenerating}>
                  <ImageIcon aria-hidden="true" /><strong>Choose 3 to 10 photos</strong><span className="hint">or drop them here, or paste</span>
                </button>
              ) : (
                <>
                  <PhotoGrid assets={assets} isGenerating={isGenerating} onRemoveAsset={onRemoveAsset} onMoveAsset={onMoveAsset} onReorderAsset={onReorderAsset} onOpenPicker={() => fileInputRef.current?.click()} />
                  <p className="hint compose-photo-count">{selectedCount} of {MAX_CLIENT_ASSETS}{selectedCount > MAX_VISION_ASSETS ? ` · The first ${MAX_VISION_ASSETS} are looked at in detail.` : ''}</p>
                </>
              )}
            </section></li>
            <li><section className="compose-step">
              <div className="compose-step-heading"><span aria-hidden="true">2</span><div><h2>Voice</h2><p className="hint">How the story should sound.</p></div></div>
              <div className="compose-voice-grid" role="radiogroup" aria-label="Voice">
                {toneOptions.map((option, index) => (
                  <button key={option.value} ref={(node) => { voiceRefs.current[index] = node }} type="button" role="radio" aria-checked={option.value === tone} tabIndex={option.value === tone ? 0 : -1} className="choice" onClick={() => onToneChange(option.value)} onKeyDown={(event) => handleVoiceKeyDown(event, index)}>
                    <strong>{option.label}{option.value === tone ? <CheckIcon aria-hidden="true" /> : null}</strong><span>{option.sample}</span>
                  </button>
                ))}
              </div>
            </section></li>
            <li><section className="compose-step">
              <div className="compose-step-heading"><span aria-hidden="true">3</span><div className="compose-detail-heading"><h2>Details</h2><span className="compose-optional">Optional</span></div></div>
              <label className="field"><span className="field-label">Anything the photos don't show?</span><textarea className="textarea" value={notes} onChange={(event) => onNotesChange(event.target.value)} rows={3} /><span className="field-hint">Names, places, what happened in between. The story will use it.</span></label>
              <details className="compose-song" open={isSongOpen} onToggle={(event) => setIsSongOpen(event.currentTarget.open)}>
                <summary><MusicIcon aria-hidden="true" />Add a song (optional)</summary>
                <div className="compose-song-content">
                  <label className="field"><span className="field-label">Song</span><input className="input" value={musicCue} onChange={(event) => handleMusicInput(event.target.value)} placeholder="Song title, or a Spotify, Apple Music or YouTube link" disabled={isGenerating} /></label>
                  <label className="btn btn-secondary btn-sm file-btn"><UploadIcon aria-hidden="true" />Attach an audio file<input ref={audioInputRef} type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg" onChange={(event) => void handleAudioFileChange(event)} disabled={isGenerating} /></label>
                  {audioError ? <p className="field-error" role="alert">{audioError}</p> : null}
                  {musicTrack?.kind === 'audio' ? <div className="compose-audio-card"><div className="row"><span>{musicTrack.name}</span><button type="button" className="btn btn-quiet btn-sm" onClick={removeMusicTrack}>Remove</button></div><audio controls preload="metadata" src={musicTrack.dataUrl} /><p className="hint">Plays while you read or play the memoir, and in the video.</p></div> : null}
                  {musicTrack?.kind === 'link' ? <div className="row compose-linked-song"><span>Linked from {musicTrack.name}</span><button type="button" className="btn btn-quiet btn-sm" onClick={removeMusicTrack}>Remove</button></div> : null}
                </div>
              </details>
            </section></li>
          </ol>
          <div className="compose-actions">
            {isFailed ? <div className="compose-failure" role="alert"><strong>We couldn't write this one.</strong><p>{generationProgress.label}</p><button type="button" className="btn btn-secondary btn-sm" onClick={onGenerate}>Try again</button></div> : null}
            {generationProgress.status === 'cancelled' ? <p className="hint">Cancelled. Your photos are still here.</p> : null}
            <button type="button" className="btn btn-primary compose-submit" onClick={onGenerate} disabled={selectedCount < 3 || isGenerating}>
              {selectedCount >= 3 ? <SparkleIcon aria-hidden="true" /> : null}{actionLabel}
            </button>
            {runtimeNote ? <p className="hint compose-runtime-note"><span className="status-dot is-warning" aria-hidden="true" />{runtimeNote}</p> : null}
          </div>
        </>
      )}
      {showAdvancedRuntimeSettings ? (
        <details className="compose-developer-settings">
          <summary>Developer: API base</summary>
          <label className="field"><span className="field-label">API base</span><input className="input" value={apiBase} onChange={(event) => onApiBaseChange(event.target.value)} placeholder="/api or http://127.0.0.1:8787/api" /></label>
        </details>
      ) : null}
    </section>
  )
}
