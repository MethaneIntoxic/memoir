import { memo, useState, type ChangeEvent } from 'react'
import { buildMusicTrackFromInput, detectMusicLink, readAudioFileAsTrack } from '../music.ts'
import type { Asset, Memoir, MemoirMusicTrack } from '../types.ts'
import {
  ArrowLeftIcon,
  EditIcon,
  EyeIcon,
  ImageIcon,
  MoreIcon,
  MusicIcon,
  SaveIcon,
  UploadIcon,
  XIcon,
} from './icons.tsx'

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

const StoryCard = memo(function StoryCard({
  sectionCount,
  asset,
  section,
  index,
  busySection,
  onSectionChange,
  onRewriteSection,
  onMoveSection,
}: Pick<EditorScreenProps, 'busySection' | 'onSectionChange' | 'onRewriteSection' | 'onMoveSection'> & {
  sectionCount: number
  asset: Asset | undefined
  section: Memoir['sections'][number]
  index: number
}) {
  const isBusy = busySection === section.id

  return (
    <article className="story-card">
      <div className="story-card-media">
        {asset ? (
          <img src={asset.dataUrl} alt="" loading="lazy" decoding="async" />
        ) : (
          <span className="image-fallback">
            <ImageIcon />
          </span>
        )}
        <span className="chapter-number">{index + 1}</span>
      </div>
      <textarea
        className="caption-input"
        aria-label={`Chapter ${index + 1} caption`}
        value={section.caption}
        rows={2}
        onChange={(event) => onSectionChange(section.id, 'caption', event.target.value)}
      />
      <textarea
        className="body-input"
        aria-label={`Chapter ${index + 1} body`}
        value={section.body}
        rows={5}
        onChange={(event) => onSectionChange(section.id, 'body', event.target.value)}
      />
      <div className="card-actions">
        <button
          type="button"
          className="icon-button"
          disabled={isBusy}
          onClick={() => onRewriteSection(section.id, 'caption')}
          aria-label={`Polish chapter ${index + 1} caption`}
          title="Polish caption with AI"
        >
          <EditIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          onClick={() => onMoveSection(section.id, -1)}
          disabled={index === 0}
          aria-label={`Move chapter ${index + 1} left`}
          title="Move earlier"
        >
          <ArrowLeftIcon />
        </button>
        <button
          type="button"
          className="icon-button"
          onClick={() => onMoveSection(section.id, 1)}
          disabled={index === sectionCount - 1}
          aria-label={`Move chapter ${index + 1} right`}
          title="Move later"
        >
          <ArrowLeftIcon className="move-right-icon" />
        </button>
        <button
          type="button"
          className="icon-button"
          disabled={isBusy}
          onClick={() => onRewriteSection(section.id, 'body')}
          aria-label={`Polish chapter ${index + 1} body`}
          title="Polish reflection with AI"
        >
          <MoreIcon />
        </button>
      </div>
    </article>
  )
})

export function EditorScreen({
  draft,
  currentAssetMap,
  busySection,
  hasUnsavedChanges,
  showDebugUi,
  onDone,
  onTitleChange,
  onSummaryChange,
  onQuoteChange,
  onNotesChange,
  onMusicCueChange,
  onMusicTrackChange,
  onSectionChange,
  onRewriteSection,
  onMoveSection,
  onSave,
  onDiagnostics,
}: EditorScreenProps) {
  const [audioError, setAudioError] = useState('')


  function handleMusicInput(value: string) {
    setAudioError('')
    onMusicCueChange(value)
    const detected = detectMusicLink(value)
    if (detected && draft.musicTrack?.kind !== 'audio') {
      onMusicTrackChange(buildMusicTrackFromInput(value))
    } else if (!detected && draft.musicTrack?.kind === 'link') {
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
      if (!draft.musicCue.trim()) {
        onMusicCueChange(track.name)
      }
    } catch (error) {
      setAudioError(error instanceof Error ? error.message : 'Could not attach that audio file.')
    }
  }

  return (
    <section className="screen editor-screen">
      <div className="editor-main">
        <div className="editor-toolbar">
          <div className="reader-toolbar-group">
            <button type="button" className="soft-button compact-button" onClick={onDone}>
              <EyeIcon />
              <span>Done</span>
            </button>
          </div>
          {hasUnsavedChanges ? (
            <span className="unsaved-badge">Unsaved edits</span>
          ) : (
            <p className="save-state">Editable storyboard</p>
          )}
        </div>

        <section className="memoir-cover">
          <div className="cover-copy">
            <p className="eyebrow">
              {new Date(draft.createdAt).toLocaleDateString(undefined, { month: 'long', year: 'numeric' })} · {draft.tone}
            </p>
            <textarea
              className="title-input"
              aria-label="Memoir title"
              value={draft.title}
              rows={4}
              onChange={(event) => onTitleChange(event.target.value)}
            />
            <textarea
              className="summary-input"
              aria-label="Memoir summary"
              value={draft.summary}
              rows={3}
              onChange={(event) => onSummaryChange(event.target.value)}
            />
          </div>
          {draft.assets[0]?.dataUrl ? (
            <img className="cover-image" src={draft.assets[0].dataUrl} alt="" decoding="async" />
          ) : null}
        </section>

        <section className="quote-panel">
          <textarea
            aria-label="Memoir quote"
            value={draft.quote}
            rows={2}
            onChange={(event) => onQuoteChange(event.target.value)}
          />
        </section>

        <section className="compose-panel editor-meta-panel">
          <label className="field-label">
            <span>Field note (shown on memoir &amp; exports)</span>
            <textarea
              aria-label="Personal field note"
              value={draft.notes}
              rows={2}
              placeholder="Add or edit your personal margin note for this day..."
              onChange={(event) => onNotesChange(event.target.value)}
            />
          </label>

          <div className="field-label soundtrack-field">
            <span>
              <MusicIcon />
              Soundtrack
            </span>
            <div className="soundtrack-input-row">
              <input
                aria-label="Soundtrack title or link"
                value={draft.musicCue}
                onChange={(event) => handleMusicInput(event.target.value)}
                placeholder="Song title, or paste a Spotify / YouTube / Apple Music link"
              />
              <label className="soft-button compact-button file-action">
                <UploadIcon />
                <span>{draft.musicTrack?.kind === 'audio' ? 'Swap MP3' : 'Attach audio'}</span>
                <input
                  type="file"
                  accept="audio/*,.mp3,.m4a,.wav,.ogg"
                  onChange={(event) => void handleAudioFileChange(event)}
                />
              </label>
            </div>
            {audioError ? <p className="field-error" role="alert">{audioError}</p> : null}
            {draft.musicTrack?.kind === 'audio' ? (
              <div className="soundtrack-attached-card">
                <div className="soundtrack-attached-head">
                  <span className="eyebrow">ATTACHED AUDIO · {draft.musicTrack.name}</span>
                  <button
                    type="button"
                    className="icon-button"
                    onClick={() => onMusicTrackChange(null)}
                    aria-label="Remove attached audio"
                  >
                    <XIcon />
                  </button>
                </div>
                <audio controls preload="metadata" src={draft.musicTrack.dataUrl} />
              </div>
            ) : null}
          </div>
        </section>

        <section className="storyboard-section">
          <div className="section-heading">
            <div>
              <p className="eyebrow">Story map</p>
              <h2>Chapters</h2>
            </div>
            <p>{draft.sections.length} beats</p>
          </div>
          <div className="storyboard-track">
            {draft.sections.map((section, index) => (
              <StoryCard
                key={section.id}
                sectionCount={draft.sections.length}
                asset={currentAssetMap.get(section.assetId)}
                section={section}
                index={index}
                busySection={busySection}
                onSectionChange={onSectionChange}
                onRewriteSection={onRewriteSection}
                onMoveSection={onMoveSection}
              />
            ))}
          </div>
        </section>
      </div>

      <aside className="editor-sidebar">
        <h3>Keep this memoir</h3>
        <p className="editor-sidebar-copy">
          Save it locally or share directly to Photos, Instagram, WhatsApp, or export as an interactive HTML zine.
        </p>
        <div className="editor-actions">
          <button type="button" className="primary-button" onClick={onSave}>
            <SaveIcon />
            <span>{hasUnsavedChanges ? 'Save changes' : 'Saved'}</span>
          </button>
        </div>
        {showDebugUi ? (
          <details className="debug-panel">
            <summary>Debug details</summary>
            <p className="diagnostic-line">Backend: {draft.diagnostics.backend}</p>
            <p className="diagnostic-line">Model: {draft.diagnostics.model}</p>
            <p className="diagnostic-line">Reason: {draft.diagnostics.reason}</p>
            {draft.diagnostics.inputWarnings?.length ? (
              <p className="diagnostic-line">Warnings: {draft.diagnostics.inputWarnings.join(', ')}</p>
            ) : null}
            <button type="button" className="soft-button" onClick={onDiagnostics}>
              Download diagnostics
            </button>
          </details>
        ) : null}
      </aside>
    </section>
  )
}
