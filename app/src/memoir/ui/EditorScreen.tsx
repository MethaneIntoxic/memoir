import { memo, useEffect, useEffectEvent, useId, useRef, useState, type ChangeEvent } from 'react'
import { buildMusicTrackFromInput, detectMusicLink, readAudioFileAsTrack } from '../music.ts'
import type { Asset, Memoir, MemoirMusicTrack } from '../types.ts'
import { ArrowDownIcon, ArrowUpIcon, BackIcon, MusicIcon, SaveIcon, UploadIcon, WandIcon, XIcon } from './icons.tsx'

type SectionField = 'caption' | 'body'

type EditorScreenProps = {
  draft: Memoir
  currentAssetMap: Map<string, Asset>
  busySection: string
  hasUnsavedChanges: boolean
  showDebugUi: boolean
  onDone: () => void
  onTitleChange: (title: string) => void
  onSummaryChange: (summary: string) => void
  onQuoteChange: (quote: string) => void
  onNotesChange: (notes: string) => void
  onMusicCueChange: (musicCue: string) => void
  onMusicTrackChange: (track: MemoirMusicTrack | null) => void
  onSectionChange: (sectionId: string, field: SectionField, value: string) => void
  onRewriteSection: (sectionId: string, field: SectionField) => void
  onMoveSection: (sectionId: string, direction: -1 | 1) => void
  onSave: () => void
  onDiagnostics: () => void
}

const ChapterFields = memo(function ChapterFields({
  sectionCount, asset, section, index, busySection, onSectionChange, onRewriteSection, onMoveSection,
}: Pick<EditorScreenProps, 'busySection' | 'onSectionChange' | 'onRewriteSection' | 'onMoveSection'> & {
  sectionCount: number
  asset: Asset | undefined
  section: Memoir['sections'][number]
  index: number
}) {
  const isBusy = busySection === section.id
  return (
    <li className="editor-chapter">
      {asset ? <img className="photo" src={asset.dataUrl} alt={section.caption} loading="lazy" decoding="async" /> : null}
      <div className="editor-chapter-fields">
        <label className="field">
          <span className="label">Caption</span>
          <textarea className="textarea editor-story-field editor-caption" value={section.caption} rows={2}
            onChange={(event) => onSectionChange(section.id, 'caption', event.target.value)} />
        </label>
        <label className="field">
          <span className="label">Text</span>
          <textarea className="textarea editor-story-field" value={section.body} rows={5}
            onChange={(event) => onSectionChange(section.id, 'body', event.target.value)} />
        </label>
        <div className="editor-chapter-actions">
          <div className="editor-rewrite-actions">
            <button type="button" className="btn btn-quiet btn-sm" disabled={isBusy} onClick={() => onRewriteSection(section.id, 'caption')}>
              <WandIcon aria-hidden="true" /><span>{isBusy ? 'Rewriting…' : 'Rewrite caption'}</span>
            </button>
            <button type="button" className="btn btn-quiet btn-sm" disabled={isBusy} onClick={() => onRewriteSection(section.id, 'body')}>
              <WandIcon aria-hidden="true" /><span>{isBusy ? 'Rewriting…' : 'Rewrite text'}</span>
            </button>
          </div>
          <span className="sr-only" role="status">{isBusy ? `Rewriting chapter ${index + 1}…` : ''}</span>
          <div className="row">
            <button type="button" className="icon-btn" onClick={() => onMoveSection(section.id, -1)} disabled={index === 0} aria-label={`Move chapter ${index + 1} up`}>
              <ArrowUpIcon aria-hidden="true" />
            </button>
            <button type="button" className="icon-btn" onClick={() => onMoveSection(section.id, 1)} disabled={index === sectionCount - 1} aria-label={`Move chapter ${index + 1} down`}>
              <ArrowDownIcon aria-hidden="true" />
            </button>
          </div>
        </div>
      </div>
    </li>
  )
})

export function EditorScreen({
  draft, currentAssetMap, busySection, hasUnsavedChanges, showDebugUi, onDone, onTitleChange,
  onSummaryChange, onQuoteChange, onNotesChange, onMusicCueChange, onMusicTrackChange,
  onSectionChange, onRewriteSection, onMoveSection, onSave, onDiagnostics,
}: EditorScreenProps) {
  const [audioError, setAudioError] = useState('')
  const [audioFile, setAudioFile] = useState<File | null>(null)
  const pendingSongUpdate = useRef<'cue' | 'attachment' | null>(null)
  const noteId = useId()
  const noteHintId = useId()
  const songId = useId()
  const audioErrorId = useId()

  const attachTrack = useEffectEvent((track: MemoirMusicTrack) => {
    pendingSongUpdate.current = 'attachment'
    onMusicTrackChange(track)
  })

  useEffect(() => {
    if (!audioFile) return
    let cancelled = false

    void readAudioFileAsTrack(audioFile).then((track) => {
      if (!cancelled) attachTrack(track)
    }).catch((error: unknown) => {
      if (!cancelled) {
        setAudioError(error instanceof Error ? error.message : 'Could not attach that audio file.')
      }
    })

    return () => { cancelled = true }
  }, [audioFile])

  useEffect(() => {
    const update = pendingSongUpdate.current
    pendingSongUpdate.current = null
    // Each callback writes from the current draft. Apply the follow-up after that draft commits.
    if (update === 'cue' && draft.musicTrack?.kind !== 'audio') {
      const track = detectMusicLink(draft.musicCue) ? buildMusicTrackFromInput(draft.musicCue) : null
      if (track || draft.musicTrack?.kind === 'link') onMusicTrackChange(track)
    } else if (update === 'attachment' && !draft.musicCue.trim() && draft.musicTrack?.kind === 'audio') {
      onMusicCueChange(draft.musicTrack.name)
    }
  }, [draft.musicCue, draft.musicTrack, onMusicCueChange, onMusicTrackChange])

  function handleMusicInput(value: string) {
    setAudioError('')
    pendingSongUpdate.current = 'cue'
    onMusicCueChange(value)
  }

  function handleAudioFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setAudioError('')
    setAudioFile(file)
  }

  return (
    <section className="screen is-read editor-screen" aria-label="Edit memoir">
      <div className="editor-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onDone}>
          <BackIcon aria-hidden="true" /><span>Done</span>
        </button>
        <p className="hint editor-save-state" role="status">
          {hasUnsavedChanges ? <span className="status-dot" aria-hidden="true" /> : null}
          {hasUnsavedChanges ? 'Unsaved changes' : 'All changes saved'}
        </p>
        <button type="button" className="btn btn-primary btn-sm" disabled={!hasUnsavedChanges} onClick={onSave}>
          <SaveIcon aria-hidden="true" /><span>Save</span>
        </button>
      </div>

      <div className="editor-cover stack">
        <h1 className="sr-only">Edit memoir</h1>
        <label className="field">
          <span className="label">Title</span>
          <textarea className="textarea editor-story-field editor-title" value={draft.title} rows={2} onChange={(event) => onTitleChange(event.target.value)} />
        </label>
        <label className="field">
          <span className="label">Summary</span>
          <textarea className="textarea editor-story-field" value={draft.summary} rows={3} onChange={(event) => onSummaryChange(event.target.value)} />
        </label>
        <label className="field">
          <span className="label">Quote</span>
          <textarea className="textarea editor-story-field editor-quote" value={draft.quote} rows={2} onChange={(event) => onQuoteChange(event.target.value)} />
        </label>
      </div>

      <section className="editor-chapters">
        <h2 className="screen-title">Chapters</h2>
        <ol className="editor-chapter-list" role="list">
          {draft.sections.map((section, index) => (
            <ChapterFields key={section.id} sectionCount={draft.sections.length} asset={currentAssetMap.get(section.assetId)}
              section={section} index={index} busySection={busySection} onSectionChange={onSectionChange}
              onRewriteSection={onRewriteSection} onMoveSection={onMoveSection} />
          ))}
        </ol>
      </section>

      <section className="editor-details stack">
        <h2 className="screen-title">Details</h2>
        <div className="field">
          <label className="label" htmlFor={noteId}>Your note</label>
          <textarea className="textarea" id={noteId} value={draft.notes} rows={3} aria-describedby={noteHintId} onChange={(event) => onNotesChange(event.target.value)} />
          <span className="field-hint" id={noteHintId}>Shown on the memoir and in exports.</span>
        </div>
        <div className="field">
          <label className="label" htmlFor={songId}>Song</label>
          <div className="editor-song-input">
            <input className="input" id={songId} value={draft.musicCue} onChange={(event) => handleMusicInput(event.target.value)} placeholder="Song title or music link" />
            <label className="btn btn-secondary btn-sm file-btn">
              <UploadIcon aria-hidden="true" /><span>Attach audio file</span>
              <input type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg" aria-label="Attach audio file" aria-describedby={audioError ? audioErrorId : undefined} onChange={handleAudioFileChange} />
            </label>
          </div>
          {audioError ? <p className="field-error" role="alert" id={audioErrorId}>{audioError}</p> : null}
          {draft.musicTrack?.kind === 'audio' ? (
            <div className="editor-attached-audio">
              <div className="row">
                <MusicIcon aria-hidden="true" /><span className="editor-audio-name">{draft.musicTrack.name}</span>
                <button type="button" className="icon-btn" onClick={() => onMusicTrackChange(null)} aria-label="Remove attached audio"><XIcon aria-hidden="true" /></button>
              </div>
              <audio controls preload="metadata" src={draft.musicTrack.dataUrl} />
            </div>
          ) : null}
        </div>
      </section>

      {showDebugUi ? (
        <details className="debug-panel">
          <summary>Debug details</summary>
          <p className="diagnostic-line">Backend: {draft.diagnostics.backend}</p>
          <p className="diagnostic-line">Model: {draft.diagnostics.model}</p>
          <p className="diagnostic-line">Reason: {draft.diagnostics.reason}</p>
          {draft.diagnostics.inputWarnings?.length ? <p className="diagnostic-line">Warnings: {draft.diagnostics.inputWarnings.join(', ')}</p> : null}
          <button type="button" className="btn btn-secondary btn-sm" onClick={onDiagnostics}>Download diagnostics</button>
        </details>
      ) : null}
    </section>
  )
}
