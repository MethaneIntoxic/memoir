import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { buildMemoirSlides } from '../../../../packages/memoir-core/index.mjs'
import { dayColourVars, deriveDayColour } from '../day-colour.ts'
import { buildMusicSearchUrl, detectMusicLink } from '../music.ts'
import type { ChromaThemeTokens } from '../palette.ts'
import { MemoirSoundscape } from '../soundscape.ts'
import type { Memoir, Theme } from '../types.ts'
import { BackIcon, CheckIcon } from './icons.tsx'
import { useDayColour } from './useDayColour.ts'

const CinemaPlayer = lazy(() => import('./CinemaPlayer.tsx').then((mod) => ({ default: mod.CinemaPlayer })))

type ReaderScreenProps = {
  draft: Memoir
  chromaTokens: ChromaThemeTokens
  daySwatches: string[]
  isSaved: boolean
  autoOpenCinema?: boolean
  onClearAutoCinema?: () => void
  onBack: () => void
  onEdit: () => void
  onSave: () => void
  onShare: () => void
  onThemeChange: (theme: Theme) => void
  onSelectChromaAccent: (hex: string) => void
  onToast?: (message: string, isError?: boolean) => void
}

export function ReaderScreen({
  draft, isSaved, autoOpenCinema = false, onClearAutoCinema,
  onBack, onEdit, onSave, onShare, onSelectChromaAccent, onToast,
}: ReaderScreenProps) {
  const colour = useDayColour(draft.assets, draft.accentColor)
  const swatches = colour.swatches.slice(0, 5)
  const selectedSwatch = (draft.accentColor ?? swatches.find((hex) => {
    const swatchColour = deriveDayColour([hex])
    return swatchColour.fill === colour.fill && swatchColour.inkDark === colour.inkDark
  }))?.toLowerCase()
  const slides = useMemo(() => buildMemoirSlides(draft), [draft])
  const soundscapeRef = useRef<MemoirSoundscape | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [cinemaOpen, setCinemaOpen] = useState(false)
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
  const date = new Date(draft.createdAt)
  const dateLabel = date.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })
  const monthLabel = date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  const voice = draft.tone.charAt(0).toUpperCase() + draft.tone.slice(1)
  const provider = parsedLink?.provider === 'spotify' ? 'Spotify'
    : parsedLink?.provider === 'youtube' ? 'YouTube'
      : parsedLink?.label
  const songName = attachedAudio?.name || (parsedLink && (!musicCue || detectMusicLink(musicCue))
    ? draft.musicTrack?.name || parsedLink.label
    : musicCue)
  const closeCinema = useCallback(() => {
    setCinemaOpen(false)
    onClearAutoCinema?.()
  }, [onClearAutoCinema])

  // When playback starts in the Library, its opener is gone by the time Cinema closes.
  const cinemaVisible = cinemaOpen || autoOpenCinema
  useEffect(() => {
    if (wasCinemaVisibleRef.current && !cinemaVisible) {
      const active = document.activeElement
      if (!active || active === document.body) {
        toolbarRef.current?.querySelector<HTMLButtonElement>('button[data-reader-play]')?.focus()
      }
    }
    wasCinemaVisibleRef.current = cinemaVisible
  }, [cinemaVisible])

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
        <button type="button" className="btn btn-quiet btn-sm" data-reader-play onClick={() => setCinemaOpen(true)}>Play</button>
        <button type="button" className="btn btn-quiet btn-sm" onClick={onEdit}>Edit</button>
        <button type="button" className="btn btn-secondary btn-sm" onClick={onShare}>Share</button>
        <button type="button" className={`btn btn-sm ${isSaved ? 'btn-quiet' : 'btn-primary'}`} aria-disabled={isSaved || undefined} onClick={isSaved ? undefined : onSave}>
          {isSaved ? <CheckIcon aria-hidden="true" /> : null}<span>{isSaved ? 'Saved' : 'Save'}</span>
        </button>
      </div>

      <article>
        <header className="reader-cover">
          <time className="reader-date" dateTime={draft.createdAt}>{dateLabel}</time>
          <h1>{draft.title}</h1>
          <p className="reader-meta">{slides.length} {slides.length === 1 ? 'photo' : 'photos'} · {voice}</p>
          <p className="reader-summary">{draft.summary}</p>
        </header>

        {swatches.length ? (
          <div className="reader-colour">
            <span className="label">Colour</span>
            <div className="reader-swatches" role="group" aria-label="Colour">
              {swatches.map((hex) => (
                <button key={hex} type="button" className="reader-swatch" aria-label="Use this colour"
                  aria-pressed={hex.toLowerCase() === selectedSwatch}
                  onClick={() => onSelectChromaAccent(hex)}>
                  <span style={{ backgroundColor: hex }} aria-hidden="true" />
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {draft.quote ? <blockquote className="reader-quote">{draft.quote}</blockquote> : null}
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
                <h2>{slide.rawCaption}</h2>
                <p className="chapter-body">{slide.rawBody}</p>
              </div>
              <figure>
                <img className="photo" src={slide.asset.dataUrl} alt={slide.rawCaption} width={slide.asset.width} height={slide.asset.height}
                  loading={index === 0 ? 'eager' : 'lazy'} decoding="async" />
              </figure>
            </li>
          ))}
        </ol>

        <footer className="reader-closing">
          {swatches.length ? (
            <div className="reader-colour-strip" aria-hidden="true">
              {swatches.map((hex) => <span key={hex} style={{ backgroundColor: hex }} />)}
            </div>
          ) : null}
          <p>Made {monthLabel}</p>
        </footer>
      </article>

      {cinemaVisible ? (
        <Suspense fallback={<p className="hint" role="status">Opening slideshow…</p>}>
          <CinemaPlayer memoir={draft} slides={slides} initialIndex={0} soundOn={soundOn} onToggleSound={toggleSound} onClose={closeCinema} />
        </Suspense>
      ) : null}
    </section>
  )
}
