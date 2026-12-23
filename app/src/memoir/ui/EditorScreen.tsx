import { memo, useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode } from 'react'
import { MAX_CLIENT_ASSETS } from '../assets.ts'
import { pendingEditorDay } from '../day-clock.ts'
import { dayColourVars } from '../day-colour.ts'
import { describeDayProblem, latestDay, memoirDay } from '../day-date.ts'
import { focusAfterHistoryMove, historyShortcut, type HistoryButton, type HistoryState } from '../edit-history.ts'
import { rewriteButtonState, type SectionField, type SectionRewrite } from '../document.ts'
import { buildMusicTrackFromInput, detectMusicLink, readAudioFileAsTrack } from '../music.ts'
import type { Asset, Feeling, Memoir, MemoirMusicTrack, MemoirVoiceNote } from '../types.ts'
import { MAX_OWN_WORDS_LENGTH } from '../own-words.ts'
import { ownNames, type NameKind } from '../people-places.ts'
import { FeelingPicker } from './FeelingPicker.tsx'
import { PhotoDialog } from './PhotoDialog.tsx'
import { TripField } from './TripField.tsx'
import { VoiceNoteField } from './VoiceNoteField.tsx'
import { NamesField } from './NamesField.tsx'
import { ArrowDownIcon, ArrowUpIcon, BackIcon, TrashIcon, XIcon } from './icons.tsx'
import { useDayColour } from './useDayColour.ts'

type EditorScreenProps = {
  draft: Memoir
  currentAssetMap: Map<string, Asset>
  busyRewrite: SectionRewrite | null
  hasUnsavedChanges: boolean
  showDebugUi: boolean
  /** Why rewriting is not possible now (the daily rewrite limit), or null. Unknown usage is null. */
  rewriteBlockedNote?: string | null
  rewriteSiteNote?: string | null
  /** What the Undo, Redo and Restore first draft buttons can do now. */
  history: HistoryState
  onUndo: () => void
  onRedo: () => void
  onRestoreFirstDraft: () => void
  onDone: () => void
  /** Called only with a real day that is not after today. */
  onDayChange: (day: string) => void
  onFeelingChange: (feeling: Feeling | null) => void
  /** Names already used in the library (people, places), offered while typing. */
  nameSuggestions: Record<NameKind, readonly string[]>
  onAddName: (kind: NameKind, name: string) => void
  /** Every trip in the library, offered while typing. */
  tripSuggestions: readonly string[]
  onTripChange: (name: string) => void
  onRemoveName: (kind: NameKind, name: string) => void
  onTitleChange: (title: string) => void
  onSummaryChange: (summary: string) => void
  onQuoteChange: (quote: string) => void
  onNotesChange: (notes: string) => void
  /** The person's own words, as typed. */
  onOwnWordsChange: (ownWords: string) => void
  /** A new recording, or null to remove it. */
  onVoiceNoteChange: (note: MemoirVoiceNote | null) => void
  /** A field to put the cursor in when the Editor opens. */
  focusField?: 'ownWords' | 'title' | null
  /** Called once the cursor is placed, so the request is not repeated. */
  onFocusHandled?: () => void
  /** `followUp` marks a change the editor makes to its own previous change, which then counts as the same undo step. */
  onMusicCueChange: (musicCue: string, followUp?: boolean) => void
  onMusicTrackChange: (track: MemoirMusicTrack | null, followUp?: boolean) => void
  onSectionChange: (sectionId: string, field: SectionField, value: string) => void
  onRewriteSection: (sectionId: string, field: SectionField) => void
  onMoveSection: (sectionId: string, direction: -1 | 1) => void
  onDeleteSection: (sectionId: string) => void
  onChangePhoto: (sectionId: string, asset: Asset) => void
  onAddPhotos: (files: File[]) => void
  onSave: () => void
  onDiagnostics: () => void
  /** Earlier versions, or nothing. */
  versionsSlot?: ReactNode
}

const ChapterFields = memo(function ChapterFields({
  sectionCount, asset, section, index, isBusy, rewriteDisabled, onSectionChange, onRewriteSection, onMoveSection, onDeleteSection, onOpenPhoto,
}: Pick<EditorScreenProps, 'onSectionChange' | 'onRewriteSection' | 'onMoveSection' | 'onDeleteSection'> & {
  onOpenPhoto: (sectionId: string) => void
  isBusy: boolean
  rewriteDisabled: boolean
  sectionCount: number
  asset: Asset | undefined
  section: Memoir['sections'][number]
  index: number
}) {
  return (
    <li className="editor-chapter">
      <div className="editor-chapter-index">
        <p className="editor-chapter-number">{index + 1}</p>
        {asset ? (
          <div className="editor-photo">
            <img className="photo" src={asset.dataUrl} alt={section.caption || `Photo ${index + 1}`} width={120} height={120} loading="lazy" decoding="async" />
            <button type="button" className="btn btn-quiet btn-sm" data-change-photo={section.id} aria-haspopup="dialog" onClick={() => onOpenPhoto(section.id)} aria-label={`Change photo ${index + 1}`}>Change photo</button>
          </div>
        ) : null}
      </div>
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
            <button type="button" className="btn btn-quiet btn-sm" disabled={rewriteDisabled || !section.caption.trim()} onClick={() => onRewriteSection(section.id, 'caption')}>
              {isBusy ? 'Rewriting…' : 'Rewrite caption'}
            </button>
            <button type="button" className="btn btn-quiet btn-sm" disabled={rewriteDisabled || !section.body.trim()} onClick={() => onRewriteSection(section.id, 'body')}>
              {isBusy ? 'Rewriting…' : 'Rewrite text'}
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
            {/* The only chapter cannot go, so it has no button. */}
            {sectionCount > 1 ? (
              <button type="button" className="icon-btn is-danger" data-delete-chapter="" onClick={() => onDeleteSection(section.id)} aria-label={`Delete chapter ${index + 1}`}>
                <TrashIcon aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </li>
  )
})

export function EditorScreen({
  draft, currentAssetMap, busyRewrite, hasUnsavedChanges, showDebugUi, rewriteBlockedNote = null, rewriteSiteNote = null,
  history, onUndo, onRedo, onRestoreFirstDraft, onDone, onDayChange, onFeelingChange, nameSuggestions, onAddName, onRemoveName, tripSuggestions, onTripChange, onTitleChange,
  onSummaryChange, onQuoteChange, onNotesChange, onOwnWordsChange, onVoiceNoteChange, focusField = null, onFocusHandled, onMusicCueChange, onMusicTrackChange,
  onSectionChange, onRewriteSection, onMoveSection, onDeleteSection, onChangePhoto, onAddPhotos, onSave, onDiagnostics, versionsSlot,
}: EditorScreenProps) {
  const colour = useDayColour(draft.assets, draft.accentColor)
  const [audioError, setAudioError] = useState('')
  const [audioFile, setAudioFile] = useState<File | null>(null)
  const pendingSongUpdate = useRef<'cue' | 'attachment' | null>(null)
  const dayId = useId()
  const dayErrorId = useId()
  // What is typed in the date field. Null shows the memoir's own day, so a half-typed date is never saved.
  const [dayInput, setDayInput] = useState<string | null>(null)
  const storedDay = memoirDay(draft)
  const dayProblem = dayInput === null ? null : describeDayProblem(dayInput)
  const pendingDay = pendingEditorDay(dayInput, storedDay)
  if (dayInput === storedDay) setDayInput(null)
  // The memoir's day moved without this field (undo, redo, first draft): drop what was half typed.
  const [seenDay, setSeenDay] = useState(storedDay)
  if (seenDay !== storedDay) {
    setSeenDay(storedDay)
    setDayInput(null)
  }

  useLayoutEffect(() => {
    if (pendingDay !== null) onDayChange(pendingDay)
  }, [pendingDay, onDayChange])
  // The sr-only line for the history buttons. `count` makes each announcement a new node, so the same words are read again.
  const [historyNote, setHistoryNote] = useState({ text: '', count: 0 })
  const historyButtons = useRef<Record<HistoryButton, HTMLButtonElement | null>>({ undo: null, redo: null, restore: null })
  const clickedHistoryButton = useRef<HistoryButton | null>(null)
  const announce = (text: string) => setHistoryNote((current) => ({ text, count: current.count + 1 }))
  const noteId = useId()
  const ownWordsId = useId()
  const ownWordsRef = useRef<HTMLTextAreaElement | null>(null)
  const titleRef = useRef<HTMLTextAreaElement | null>(null)
  const addPhotosRef = useRef<HTMLInputElement | null>(null)
  const [photoSectionId, setPhotoSectionId] = useState<string | null>(null)
  const photoAsset = currentAssetMap.get(draft.sections.find(({ id }) => id === photoSectionId)?.assetId ?? '')
  const closePhoto = () => {
    const opener = `[data-change-photo="${CSS.escape(photoSectionId ?? '')}"]`
    setPhotoSectionId(null)
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(opener)?.focus())
  }
  const songId = useId()
  const audioErrorId = useId()

  // "Add your own words" in the Reader opens the Editor with the cursor in that field.
  const placeFocus = useEffectEvent(() => {
    if (focusField === 'ownWords') ownWordsRef.current?.focus()
    // The title is only the date so far, so typing takes its place.
    if (focusField === 'title') titleRef.current?.select()
    if (focusField) onFocusHandled?.()
  })
  useEffect(() => { placeFocus() }, [])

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
      if (track || draft.musicTrack?.kind === 'link') onMusicTrackChange(track, true)
    } else if (update === 'attachment' && !draft.musicCue.trim() && draft.musicTrack?.kind === 'audio') {
      onMusicCueChange(draft.musicTrack.name, true)
    }
  }, [draft.musicCue, draft.musicTrack, onMusicCueChange, onMusicTrackChange])

  function undo() { onUndo(); announce('Undone') }
  function redo() { onRedo(); announce('Redone') }
  function restoreFirstDraft() { onRestoreFirstDraft(); announce('Back to the first draft') }

  // A button that turns itself off by being pressed would drop focus to the page: pass it to one that is still on.
  useLayoutEffect(() => {
    const clicked = clickedHistoryButton.current
    clickedHistoryButton.current = null
    const next = clicked ? focusAfterHistoryMove(clicked, history) : null
    if (next) historyButtons.current[next]?.focus()
  })

  // Deleting a chapter takes the button that was pressed with it. The focus goes to the chapter that moved into its place (the last one when the
  // last was deleted), or to that chapter's text when it is the only one left and so has no delete button.
  const chaptersRef = useRef<HTMLOListElement | null>(null)
  const deletedChapter = useRef<number | null>(null)
  const deleteChapter = useCallback((sectionId: string) => {
    deletedChapter.current = [...(chaptersRef.current?.children ?? [])].findIndex((item) => item.contains(document.activeElement))
    onDeleteSection(sectionId)
  }, [onDeleteSection])
  useLayoutEffect(() => {
    const index = deletedChapter.current
    deletedChapter.current = null
    if (index === null || index < 0) return
    const items = chaptersRef.current?.children
    const item = items?.[Math.min(index, items.length - 1)]
    const next = item?.querySelector<HTMLElement>('[data-delete-chapter]') ?? item?.querySelector<HTMLElement>('textarea')
    next?.focus()
  }, [draft.sections])

  // Ctrl or Cmd + Z, Ctrl or Cmd + Shift + Z, Ctrl + Y. Inside a text field the browser's own undo is left alone.
  const handleShortcut = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    const action = historyShortcut(event, event.target instanceof HTMLElement ? event.target : null)
    if (action === 'undo' && history.canUndo) undo()
    else if (action === 'redo' && history.canRedo) redo()
    else return
    event.preventDefault()
  })

  useEffect(() => {
    document.addEventListener('keydown', handleShortcut)
    return () => document.removeEventListener('keydown', handleShortcut)
  }, [])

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
    <section className="screen is-read day editor-screen" style={dayColourVars(colour) as CSSProperties} aria-label="Edit memoir">
      <div className="editor-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onDone}>
          <BackIcon aria-hidden="true" /><span>Done</span>
        </button>
        <p className="hint" role="status">
          {hasUnsavedChanges ? 'Unsaved changes' : 'All changes saved'}
        </p>
        <div className="row editor-history" role="group" aria-label="Edit history">
          <button type="button" className="btn btn-secondary btn-sm" disabled={!history.canUndo} aria-keyshortcuts="Control+Z Meta+Z"
            ref={(node) => { historyButtons.current.undo = node }} onClick={() => { clickedHistoryButton.current = 'undo'; undo() }}>
            Undo
          </button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!history.canRedo} aria-keyshortcuts="Control+Shift+Z Meta+Shift+Z Control+Y"
            ref={(node) => { historyButtons.current.redo = node }} onClick={() => { clickedHistoryButton.current = 'redo'; redo() }}>
            Redo
          </button>
          <button type="button" className="btn btn-quiet btn-sm" disabled={!history.canRestoreFirst}
            ref={(node) => { historyButtons.current.restore = node }} onClick={() => { clickedHistoryButton.current = 'restore'; restoreFirstDraft() }}>
            Restore first draft
          </button>
          <span className="sr-only" role="status"><span key={historyNote.count}>{historyNote.text}</span></span>
        </div>
        <button type="button" className="btn btn-primary btn-sm" disabled={!hasUnsavedChanges} aria-keyshortcuts="Control+S Meta+S" onClick={onSave}>
          Save
        </button>
      </div>

      <div className="editor-cover stack">
        <h1 className="sr-only">Edit memoir</h1>
        <div className="field editor-date">
          <label className="label" htmlFor={dayId}>Date</label>
          <input
            className="input"
            id={dayId}
            type="date"
            value={dayInput ?? storedDay}
            min="1900-01-01"
            max={latestDay()}
            aria-invalid={dayProblem ? true : undefined}
            aria-describedby={dayProblem ? dayErrorId : undefined}
            onChange={(event) => {
              const value = event.target.value
              const problem = describeDayProblem(value)
              setDayInput(problem ? value : null)
              if (!problem) onDayChange(value)
            }}
            onBlur={() => {
              const day = pendingEditorDay(dayInput, storedDay)
              if (day !== null) onDayChange(day)
              setDayInput(null)
            }}
          />
          {dayProblem ? <p className="field-error" id={dayErrorId}>{dayProblem}</p> : null}
        </div>
        <FeelingPicker variant="field" feeling={draft.feeling} onChange={onFeelingChange} />
        <NamesField label="People" names={ownNames(draft, 'people')} suggestions={nameSuggestions.people}
          onAdd={(name) => onAddName('people', name)} onRemove={(name) => onRemoveName('people', name)} />
        <NamesField label="Places" names={ownNames(draft, 'places')} suggestions={nameSuggestions.places}
          onAdd={(name) => onAddName('places', name)} onRemove={(name) => onRemoveName('places', name)} />
        <TripField trip={draft.trip} suggestions={tripSuggestions} onChange={onTripChange} />
        <label className="field">
          <span className="label">Title</span>
          <textarea ref={titleRef} className="textarea editor-story-field editor-title" value={draft.title} rows={2} onChange={(event) => onTitleChange(event.target.value)} />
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
        {rewriteBlockedNote || rewriteSiteNote ? (
          <p className="editor-rewrite-note" role="status">{rewriteBlockedNote ?? rewriteSiteNote}</p>
        ) : null}
        <ol className="editor-chapter-list" role="list" ref={chaptersRef}>
          {draft.sections.map((section, index) => {
            const { busy, disabled } = rewriteButtonState(draft.id, section.id, busyRewrite, rewriteBlockedNote !== null)
            return (
              <ChapterFields key={section.id} sectionCount={draft.sections.length} asset={currentAssetMap.get(section.assetId)}
                section={section} index={index} isBusy={busy} rewriteDisabled={disabled} onSectionChange={onSectionChange}
                onRewriteSection={onRewriteSection} onMoveSection={onMoveSection} onDeleteSection={deleteChapter} onOpenPhoto={setPhotoSectionId} />
            )
          })}
        </ol>
        {draft.assets.length < MAX_CLIENT_ASSETS ? (
          <div className="editor-add-photos">
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => addPhotosRef.current?.click()}>Add photos</button>
            <input ref={addPhotosRef} className="sr-only" type="file" accept="image/*" multiple tabIndex={-1} aria-label="Add photos to this memoir"
              onChange={(event) => { const files = [...event.target.files ?? []]; event.target.value = ''; if (files.length) onAddPhotos(files) }} />
          </div>
        ) : null}
      </section>
      {photoSectionId && photoAsset ? (
        <PhotoDialog key={photoSectionId} asset={photoAsset} onCancel={closePhoto} onUse={(asset) => { onChangePhoto(photoSectionId, asset); closePhoto() }} />
      ) : null}

      <section className="editor-details stack">
        <h2 className="screen-title">Details</h2>
        <div className="field">
          <label className="label" htmlFor={noteId}>Your note</label>
          <textarea className="textarea editor-story-field" id={noteId} value={draft.notes} rows={3} placeholder="Anything the photos don't show" onChange={(event) => onNotesChange(event.target.value)} />
        </div>
        <div className="field">
          <label className="label" htmlFor={ownWordsId}>In your own words</label>
          <textarea className="textarea editor-story-field" id={ownWordsId} ref={ownWordsRef} value={draft.ownWords ?? ''} rows={2}
            maxLength={MAX_OWN_WORDS_LENGTH} placeholder="What do you want to remember about this day?"
            onChange={(event) => onOwnWordsChange(event.target.value)} />
        </div>
        <VoiceNoteField note={draft.voiceNote} onChange={onVoiceNoteChange} />
        <div className="field">
          <label className="label" htmlFor={songId}>Song</label>
          <div className="editor-song-input">
            <input className="input" id={songId} value={draft.musicCue} onChange={(event) => handleMusicInput(event.target.value)} placeholder="Song title or music link" />
            <label className="btn btn-secondary btn-sm file-btn">
              Attach audio file
              <input type="file" accept="audio/*,.mp3,.m4a,.wav,.ogg" aria-label="Attach audio file" aria-describedby={audioError ? audioErrorId : undefined} onChange={handleAudioFileChange} />
            </label>
          </div>
          {audioError ? <p className="field-error" role="alert" id={audioErrorId}>{audioError}</p> : null}
          {draft.musicTrack?.kind === 'audio' ? (
            <div className="editor-attached-audio">
              <div className="row">
                <span className="editor-audio-name">{draft.musicTrack.name}</span>
                <button type="button" className="icon-btn" onClick={() => onMusicTrackChange(null)} aria-label="Remove attached audio"><XIcon aria-hidden="true" /></button>
              </div>
              <audio controls preload="metadata" src={draft.musicTrack.dataUrl} aria-label={draft.musicTrack.name} />
            </div>
          ) : null}
        </div>
      </section>

      {versionsSlot}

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
