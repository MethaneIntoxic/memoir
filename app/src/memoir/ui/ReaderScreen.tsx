import { Fragment, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { buildMemoirSlides } from '../../../../packages/memoir-core/index.mjs'
import { describeSeal, isSealed } from '../capsule.ts'
import { dayColourVars, deriveDayColour } from '../day-colour.ts'
import { formatDayDate, formatMonthYear, memoirDay } from '../day-date.ts'
import { MIN_STORY_PHOTOS } from '../assets.ts'
import { tripOf } from '../collection.ts'
import { hasStory } from '../document.ts'
import { isPlainDraftBackend, PLAIN_DRAFT_NOTICE } from '../generation.ts'
import { buildMusicSearchUrl, detectMusicLink } from '../music.ts'
import { MemoirSoundscape } from '../soundscape.ts'
import type { Feeling, Memoir } from '../types.ts'
import { dayDetails } from '../day-details.ts'
import { ownWordsOf } from '../own-words.ts'
import { formatSeconds, voiceNoteOf } from '../voice-note.ts'
import { nameKey, namesOf, type NameFilter, type NameKind } from '../people-places.ts'
import { FeelingPicker } from './FeelingPicker.tsx'
import { SealDialog } from './SealDialog.tsx'
import { BackIcon, CheckIcon } from './icons.tsx'
import { useDayColour } from './useDayColour.ts'

const CinemaPlayer = lazy(() => import('./CinemaPlayer.tsx').then((mod) => ({ default: mod.CinemaPlayer })))

type ReaderScreenProps = {
  draft: Memoir
  /** The device's local day (YYYY-MM-DD). A sealed memoir opens by itself on its day. */
  today: string
  isSaved: boolean
  /** The slideshow is open. The app owns this so that Back can close it. */
  cinemaOpen: boolean
  onOpenCinema: () => void
  onCloseCinema: () => void
  onBack: () => void
  onEdit: () => void
  /** Has the story written for a memoir that is only photos so far. */
  onWriteStory?: () => void
  /** Opens the Editor with the cursor in the person's own words. */
  onAddOwnWords: () => void
  onSave: () => void
  onShare: () => void
  onSelectChromaAccent: (hex: string) => void
  onFeelingChange: (feeling: Feeling | null) => void
  /** Opens the page of the trip this day is on. */
  onOpenTrip?: (name: string) => void
  /** Opens the Library filtered to this person or place. */
  onBrowseName: (filter: NameFilter) => void
  /** The names the saved, open library has. A name outside it (only in an unsaved edit) is not a link. */
  browsableNames: Record<NameKind, readonly string[]>
  /** Seals the memoir until this day and saves it. */
  onSeal: (day: string) => void
  /** Opens a sealed memoir early (after the person has confirmed) and saves it. */
  onUnseal: () => void
  onToast?: (message: string, isError?: boolean) => void
}

/** "With Mum, Sam · In Tokyo": each name opens the Library filtered to it. Nothing when there are no names. */
function ReaderCompany({ draft, today, onBrowseName, browsableNames }: Pick<ReaderScreenProps, 'draft' | 'today' | 'onBrowseName' | 'browsableNames'>) {
  const groups = ([['people', 'With'], ['places', 'In']] as const)
    .map(([kind, lead]) => ({ kind, lead, names: namesOf(draft, kind, today) }))
    .filter((group) => group.names.length > 0)
  if (groups.length === 0) return null
  return (
    <p className="reader-meta reader-company">
      {groups.map((group, groupIndex) => (
        <Fragment key={group.kind}>
          {groupIndex > 0 ? ' · ' : null}
          {group.lead}{' '}
          {group.names.map((name, index) => (
            <Fragment key={name}>
              {index > 0 ? ', ' : null}
              {browsableNames[group.kind].some((known) => nameKey(known) === nameKey(name)) ? (
                <button type="button" className="link-btn" aria-label={`Show days ${group.kind === 'places' ? 'in' : 'with'} ${name}`} onClick={() => onBrowseName({ kind: group.kind, name })}>{name}</button>
              ) : name}
            </Fragment>
          ))}
        </Fragment>
      ))}
    </p>
  )
}

/** A sealed memoir shows only its day, its colour and when it opens. Nothing of what is inside. */
function SealedReader({ draft, onBack, onUnseal }: Pick<ReaderScreenProps, 'draft' | 'onBack' | 'onUnseal'>) {
  const colour = useDayColour(draft.assets, draft.accentColor)
  const day = memoirDay(draft)
  const dateLabel = formatDayDate(day)

  return (
    <section className="screen is-page day reader-screen reader-sealed" style={dayColourVars(colour) as CSSProperties}>
      <div className="reader-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}>
          <BackIcon aria-hidden="true" /><span>Library</span>
        </button>
      </div>
      <article>
        <header className="reader-cover">
          {dateLabel ? <time className="reader-date" dateTime={day}>{dateLabel}</time> : null}
          <h1 tabIndex={-1}>{describeSeal(draft)}</h1>
        </header>
        <div className="reader-sealed-actions">
          <button type="button" className="btn btn-secondary" onClick={onUnseal}>Open it now</button>
        </div>
      </article>
    </section>
  )
}

export function ReaderScreen(props: ReaderScreenProps) {
  return isSealed(props.draft, props.today)
    ? <SealedReader draft={props.draft} onBack={props.onBack} onUnseal={props.onUnseal} />
    : <OpenReader {...props} />
}

function OpenReader({
  draft, isSaved, today, cinemaOpen, onOpenCinema, onCloseCinema,
  onBack, onEdit, onWriteStory, onAddOwnWords, onSave, onShare, onSelectChromaAccent, onFeelingChange, onBrowseName, browsableNames, onOpenTrip, onSeal, onToast,
}: ReaderScreenProps) {
  const [sealing, setSealing] = useState(false)
  const sealOpenerRef = useRef<HTMLButtonElement | null>(null)
  const colour = useDayColour(draft.assets, draft.accentColor)
  const swatches = colour.swatches.slice(0, 5)
  const selectedSwatch = (draft.accentColor ?? swatches.find((hex) => {
    const swatchColour = deriveDayColour([hex])
    return swatchColour.fill === colour.fill && swatchColour.inkDark === colour.inkDark
  }))?.toLowerCase()
  const slides = useMemo(() => buildMemoirSlides(draft), [draft])
  const soundscapeRef = useRef<MemoirSoundscape | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [soundOn, setSoundOn] = useState(false)
  const [showEmbedPlayer, setShowEmbedPlayer] = useState(false)
  const [failedAudioUrl, setFailedAudioUrl] = useState<string | null>(null)
  const toolbarRef = useRef<HTMLDivElement | null>(null)
  const wasCinemaVisibleRef = useRef(false)
  const attachedAudio = draft.musicTrack?.kind === 'audio' ? draft.musicTrack : null
  const musicCue = draft.musicCue.trim()
  const parsedLink = useMemo(
    () => detectMusicLink(draft.musicTrack?.kind === 'link' ? draft.musicTrack.url : musicCue),
    [musicCue, draft.musicTrack],
  )
  const day = memoirDay(draft)
  const dateLabel = formatDayDate(day)
  const monthLabel = formatMonthYear(day)
  const voice = draft.tone.charAt(0).toUpperCase() + draft.tone.slice(1)
  const provider = parsedLink?.provider === 'spotify' ? 'Spotify'
    : parsedLink?.provider === 'youtube' ? 'YouTube'
      : parsedLink?.label
  const songName = attachedAudio?.name || (parsedLink && (!musicCue || detectMusicLink(musicCue))
    ? draft.musicTrack?.name || parsedLink.label
    : musicCue)
  const isPlainDraft = isPlainDraftBackend(draft.diagnostics.backend)
  const ownWords = ownWordsOf(draft, today)
  const voiceNote = voiceNoteOf(draft, today)
  const details = useMemo(() => dayDetails(draft, today), [draft, today])

  // When playback starts in the Library, its opener is gone by the time Cinema closes.
  useEffect(() => {
    if (wasCinemaVisibleRef.current && !cinemaOpen) {
      const active = document.activeElement
      if (!active || active === document.body) {
        toolbarRef.current?.querySelector<HTMLButtonElement>('button[data-reader-play]')?.focus()
      }
    }
    wasCinemaVisibleRef.current = cinemaOpen
  }, [cinemaOpen])

  useEffect(() => {
    const audio = audioRef.current
    return () => {
      soundscapeRef.current?.stop()
      audio?.pause()
    }
  }, [attachedAudio?.dataUrl])

  const toggleSound = useCallback(() => {
    const audio = audioRef.current
    if (attachedAudio && audio) {
      soundscapeRef.current?.stop()
      if (!audio.paused) {
        audio.pause()
      } else {
        void audio.play().catch((error: unknown) => {
          if (audioRef.current === audio && !(error instanceof DOMException && error.name === 'AbortError')) {
            onToast?.('Could not play the song. Try again.', true)
          }
        })
      }
      return
    }
    soundscapeRef.current ??= new MemoirSoundscape()
    if (soundOn) {
      soundscapeRef.current.stop()
      setSoundOn(false)
    } else {
      const started = soundscapeRef.current.start(draft.tone)
      setSoundOn(started)
      if (!started) onToast?.('Could not play sound. Try again.', true)
    }
  }, [attachedAudio, draft.tone, onToast, soundOn])

  return (
    <section className="screen is-page day reader-screen" style={dayColourVars(colour) as CSSProperties}>
      <div className="reader-toolbar" ref={toolbarRef}>
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}>
          <BackIcon aria-hidden="true" /><span>Library</span>
        </button>
        <button type="button" className="btn btn-quiet btn-sm" data-reader-play onClick={onOpenCinema}>Play</button>
        <button type="button" className="btn btn-quiet btn-sm" onClick={onEdit}>Edit</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onShare}>Share</button>
        <button type="button" className="btn btn-quiet btn-sm" ref={sealOpenerRef} aria-haspopup="dialog" onClick={() => setSealing(true)}>Seal until a date</button>
        <button type="button" className={`btn btn-sm ${isSaved ? 'btn-quiet' : 'btn-primary'}`} aria-disabled={isSaved || undefined} aria-keyshortcuts="Control+S Meta+S" onClick={isSaved ? undefined : onSave}>
          {isSaved ? <CheckIcon aria-hidden="true" /> : null}<span>{isSaved ? 'Saved' : 'Save'}</span>
        </button>
      </div>

      <article>
        <header className="reader-cover">
          {dateLabel ? <time className="reader-date" dateTime={day}>{dateLabel}</time> : null}
          <h1 tabIndex={-1}>{draft.title}</h1>
          <p className="reader-meta">{slides.length} {slides.length === 1 ? 'photo' : 'photos'} · {voice}</p>
          <ReaderCompany draft={draft} today={today} onBrowseName={onBrowseName} browsableNames={browsableNames} />
          {tripOf(draft, today) ? (
            <p className="reader-meta">
              Trip: {isSaved && onOpenTrip ? <button type="button" className="link-btn" onClick={() => onOpenTrip(tripOf(draft, today))}>{tripOf(draft, today)}</button> : tripOf(draft, today)}
            </p>
          ) : null}
          {draft.summary.trim() ? <p className="reader-summary">{draft.summary}</p> : null}
          {isPlainDraft ? <p className="reader-plain-notice" role="note">{PLAIN_DRAFT_NOTICE}</p> : null}
        </header>

        {onWriteStory && !hasStory(draft) ? (
          <div className="reader-write">
            <button type="button" className="btn btn-primary" onClick={onEdit}>Write it myself</button>
            {draft.assets.length >= MIN_STORY_PHOTOS ? <button type="button" className="btn btn-secondary" onClick={onWriteStory}>Write my story</button> : null}
          </div>
        ) : null}

        {swatches.length ? (
          <div className="reader-colour">
            <span className="label">Colour</span>
            <div className="reader-swatches" role="group" aria-label="Colour">
              {swatches.map((hex, index) => (
                <button key={`${hex}-${index}`} type="button" className="reader-swatch" aria-label={`Use colour ${index + 1} of ${swatches.length}`}
                  aria-pressed={hex.toLowerCase() === selectedSwatch}
                  onClick={() => onSelectChromaAccent(hex)}>
                  <span style={{ backgroundColor: hex }} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        <div className="reader-feeling">
          <FeelingPicker feeling={draft.feeling} onChange={onFeelingChange} />
        </div>

        {draft.quote ? <blockquote className="reader-quote">{draft.quote}</blockquote> : null}
        {ownWords ? (
          <aside className="reader-detail reader-own-words">
            <h2 className="label">In your words</h2>
            <p>{ownWords}</p>
          </aside>
        ) : (
          <div className="reader-own-words-add">
            <button type="button" className="btn btn-quiet btn-sm" onClick={onAddOwnWords}>Add your own words</button>
          </div>
        )}
        {voiceNote ? (
          <section className="reader-detail reader-voice-note">
            <h2 className="label">Voice note</h2>
            <p className="voice-note-length">{formatSeconds(voiceNote.seconds)}</p>
            <audio controls preload="metadata" src={voiceNote.dataUrl} aria-label="Voice note" />
          </section>
        ) : null}
        {draft.notes.trim() ? (
          <aside className="reader-detail reader-note">
            <h2 className="label">Your note</h2>
            <p>{draft.notes.trim()}</p>
          </aside>
        ) : null}

        {attachedAudio || parsedLink || musicCue ? (
          <section className="reader-detail">
            <h2 className="label">Song</h2>
            <div className="reader-soundtrack-row">
              <p className="reader-song">{songName}</p>
              {attachedAudio ? (
                <audio
                  ref={audioRef}
                  controls
                  loop
                  preload="metadata"
                  src={attachedAudio.dataUrl}
                  aria-label={songName}
                  onPlay={() => setSoundOn(true)}
                  onPause={() => setSoundOn(false)}
                  onError={() => setFailedAudioUrl(attachedAudio.dataUrl)}
                />
              ) : (
                <div className="reader-soundtrack-actions">
                  {parsedLink ? (
                    <>
                      {parsedLink.embedUrl ? <button type="button" className="btn btn-quiet btn-sm" aria-expanded={showEmbedPlayer} onClick={() => setShowEmbedPlayer((open) => !open)}>{showEmbedPlayer ? 'Hide player' : 'Play here'}</button> : null}
                      <a className="link-btn" href={parsedLink.url} target="_blank" rel="noopener noreferrer">Open in {provider}</a>
                    </>
                  ) : (
                    <>
                      <a className="link-btn" href={buildMusicSearchUrl('spotify', musicCue)} target="_blank" rel="noopener noreferrer">Find it on Spotify</a>
                      <a className="link-btn" href={buildMusicSearchUrl('youtube', musicCue)} target="_blank" rel="noopener noreferrer">Find it on YouTube</a>
                    </>
                  )}
                </div>
              )}
              {attachedAudio && failedAudioUrl === attachedAudio.dataUrl ? (
                <p className="reader-audio-error" role="alert">This audio file can't be played. Attach it again in Edit.</p>
              ) : null}
            </div>
            {showEmbedPlayer && parsedLink?.embedUrl ? <iframe className="reader-soundtrack-embed" title={`Song player for ${draft.title}`} src={parsedLink.embedUrl} loading="lazy" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" /> : null}
          </section>
        ) : null}

        <ol className="chapters" role="list">
          {slides.map((slide, index) => (
            <li className="chapter" key={slide.id}>
              <div className="chapter-copy">
                <p className="chapter-number">{index + 1}</p>
                {slide.rawCaption.trim() ? <h2>{slide.rawCaption}</h2> : null}
                {slide.rawBody.trim() ? <p className="chapter-body">{slide.rawBody}</p> : null}
              </div>
              <figure>
                <img className="photo" src={slide.asset.dataUrl} alt={slide.rawCaption || `Photo ${index + 1}`} width={slide.asset.width} height={slide.asset.height}
                  loading={index === 0 ? 'eager' : 'lazy'} decoding="async" />
              </figure>
            </li>
          ))}
        </ol>

        <footer className="reader-closing">
          {swatches.length ? (
            <div className="reader-colour-strip" aria-hidden="true">
              {swatches.map((hex, index) => <span key={`${hex}-${index}`} style={{ backgroundColor: hex }} />)}
            </div>
          ) : null}
          {monthLabel ? <p>{monthLabel}</p> : null}
        </footer>
      </article>

      {sealing ? (
        <SealDialog
          today={today}
          hasUnsavedChanges={!isSaved}
          onSeal={(day) => { setSealing(false); onSeal(day) }}
          onCancel={() => { setSealing(false); window.requestAnimationFrame(() => sealOpenerRef.current?.focus()) }}
        />
      ) : null}

      {cinemaOpen ? (
        <Suspense fallback={<p className="hint" role="status">Opening slideshow…</p>}>
          <CinemaPlayer
            memoir={draft}
            slides={slides}
            initialIndex={0}
            soundOn={soundOn}
            onToggleSound={toggleSound}
            onClose={onCloseCinema}
            details={details}
            dayStyle={dayColourVars(colour) as CSSProperties}
          />
        </Suspense>
      ) : null}
    </section>
  )
}
