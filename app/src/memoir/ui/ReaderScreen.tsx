import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import { buildMemoirSlides } from '../../../../packages/memoir-core/index.mjs'
import { buildMusicSearchUrl, detectMusicLink } from '../music.ts'
import type { ChromaThemeTokens } from '../palette.ts'
import { MemoirSoundscape } from '../soundscape.ts'
import type { Memoir, Theme } from '../types.ts'
import { BackIcon, CheckIcon, EditIcon, MusicIcon, PauseIcon, PlayIcon, ShareIcon } from './icons.tsx'
import { buildPageChromaVars, LOOK_OPTIONS } from './looks.ts'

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
  draft, chromaTokens, daySwatches, isSaved, autoOpenCinema = false, onClearAutoCinema,
  onBack, onEdit, onSave, onShare, onThemeChange, onSelectChromaAccent, onToast,
}: ReaderScreenProps) {
  const slides = useMemo(() => buildMemoirSlides(draft), [draft])
  const soundscapeRef = useRef<MemoirSoundscape | null>(null)
  const audioRef = useRef<HTMLAudioElement | null>(null)
  const [cinemaOpen, setCinemaOpen] = useState(false)
  const [soundOn, setSoundOn] = useState(false)
  const [showEmbedPlayer, setShowEmbedPlayer] = useState(false)
  const attachedAudio = draft.musicTrack?.kind === 'audio' ? draft.musicTrack : null
  const musicCue = draft.musicCue.trim()
  const parsedLink = useMemo(
    () => detectMusicLink(draft.musicTrack?.kind === 'link' ? draft.musicTrack.url : musicCue),
    [musicCue, draft.musicTrack],
  )
  const date = new Date(draft.createdAt)
  const dateLabel = date.toLocaleDateString(undefined, { month: 'long', day: 'numeric', year: 'numeric' })
  const monthLabel = date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })
  const voice = draft.tone.charAt(0).toUpperCase() + draft.tone.slice(1)
  const provider = parsedLink?.provider === 'spotify' ? 'Spotify'
    : parsedLink?.provider === 'youtube' ? 'YouTube'
      : parsedLink?.label
  const songName = attachedAudio?.name || (parsedLink && (!musicCue || detectMusicLink(musicCue))
    ? draft.musicTrack?.name || parsedLink.label
    : musicCue)
  const previewColours = daySwatches.slice(0, 3)
  const photoPreview = previewColours.length > 1
    ? `linear-gradient(135deg, ${previewColours.join(', ')})`
    : previewColours[0]

  const closeCinema = useCallback(() => {
    setCinemaOpen(false)
    onClearAutoCinema?.()
  }, [onClearAutoCinema])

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
    <section className="screen is-page reader-screen">
      <div className="reader-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}>
          <BackIcon aria-hidden="true" /><span>Library</span>
        </button>
        <div className="reader-toolbar-actions">
          <button type="button" className="icon-btn reader-compact-action" aria-label="Play" onClick={() => setCinemaOpen(true)}>
            <PlayIcon aria-hidden="true" />
          </button>
          <button type="button" className="btn btn-quiet btn-sm reader-wide-action" onClick={() => setCinemaOpen(true)}>
            <PlayIcon aria-hidden="true" /><span>Play</span>
          </button>
          <button type="button" className="icon-btn reader-compact-action" aria-label="Edit" onClick={onEdit}>
            <EditIcon aria-hidden="true" />
          </button>
          <button type="button" className="btn btn-quiet btn-sm reader-wide-action" onClick={onEdit}>
            <EditIcon aria-hidden="true" /><span>Edit</span>
          </button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onShare}>
            <ShareIcon aria-hidden="true" /><span>Share</span>
          </button>
          <button type="button" className={`btn btn-sm ${isSaved ? 'btn-quiet' : 'btn-primary'}`} aria-disabled={isSaved || undefined} onClick={isSaved ? undefined : onSave}>
            {isSaved ? <CheckIcon aria-hidden="true" /> : null}<span>{isSaved ? 'Saved' : 'Save'}</span>
          </button>
        </div>
      </div>
      {!isSaved ? <p className="hint reader-save-hint">Not saved yet. Save it to keep it in your library.</p> : null}

      <div className="reader-look">
        <span className="label">Look</span>
        <div className="reader-look-options">
          <div className="segmented" role="radiogroup" aria-label="Look">
            {LOOK_OPTIONS.map((option, index) => {
              const background = option.preview
                ? `linear-gradient(135deg, ${option.preview[0]} 50%, ${option.preview[1]} 50%)`
                : photoPreview
              return (
                <button key={option.value} type="button" role="radio" aria-checked={draft.theme === option.value}
                  tabIndex={draft.theme === option.value ? 0 : -1}
                  onClick={() => onThemeChange(option.value)}
                  onKeyDown={(event) => {
                    let next: number
                    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = (index + 1) % LOOK_OPTIONS.length
                    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = (index - 1 + LOOK_OPTIONS.length) % LOOK_OPTIONS.length
                    else if (event.key === 'Home') next = 0
                    else if (event.key === 'End') next = LOOK_OPTIONS.length - 1
                    else return
                    event.preventDefault()
                    onThemeChange(LOOK_OPTIONS[next].value)
                    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
                  }}>
                  <span className="reader-look-dot" style={{ background }} aria-hidden="true" />
                  {option.label}
                </button>
              )
            })}
          </div>
        </div>
        {draft.theme === 'photo-chroma' && daySwatches.length ? (
          <div className="reader-swatches">
            {daySwatches.slice(0, 5).map((hex) => (
              <button key={hex} type="button" className="reader-swatch" aria-label="Use this colour"
                aria-pressed={hex.toLowerCase() === (draft.accentColor || chromaTokens.leadHex).toLowerCase()}
                onClick={() => onSelectChromaAccent(hex)}>
                <span style={{ backgroundColor: hex }} aria-hidden="true" />
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <article className={`memoir-page theme-${draft.theme}`} style={draft.theme === 'photo-chroma' ? buildPageChromaVars(chromaTokens) as CSSProperties : undefined}>
        <header className="reader-cover">
          <p className="reader-meta"><time dateTime={draft.createdAt}>{dateLabel}</time> · {slides.length} {slides.length === 1 ? 'photo' : 'photos'} · {voice}</p>
          <h1>{draft.title}</h1>
          <p className="reader-summary">{draft.summary}</p>
          {draft.quote ? <blockquote>{draft.quote}</blockquote> : null}
          {draft.notes.trim() ? (
            <aside className="reader-note">
              <h2>Your note</h2><p>{draft.notes.trim()}</p>
            </aside>
          ) : null}

          {attachedAudio || parsedLink || musicCue ? (
            <div className="reader-soundtrack">
              <div className="reader-soundtrack-row">
                <div className="reader-song">
                  <MusicIcon aria-hidden="true" />
                  <span>{songName}</span>
                </div>
                <div className="reader-soundtrack-actions">
                  {attachedAudio ? (
                    <button type="button" className="btn btn-quiet btn-sm" onClick={toggleSound}>
                      {soundOn ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}{soundOn ? 'Pause' : 'Play'}
                    </button>
                  ) : parsedLink ? (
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
              </div>
              {attachedAudio ? <audio ref={audioRef} loop preload="metadata" src={attachedAudio.dataUrl} onPlay={() => setSoundOn(true)} onPause={() => setSoundOn(false)} /> : null}
              {showEmbedPlayer && parsedLink?.embedUrl ? <iframe className="reader-soundtrack-embed" title={`Song player for ${draft.title}`} src={parsedLink.embedUrl} loading="lazy" allow="autoplay; clipboard-write; encrypted-media; fullscreen; picture-in-picture" /> : null}
            </div>
          ) : null}
        </header>

        <ol className="chapters" role="list">
          {slides.map((slide, index) => (
            <li className="chapter" key={slide.id}>
              <figure>
                <img className="photo" src={slide.asset.dataUrl} alt={slide.rawCaption} width={slide.asset.width} height={slide.asset.height}
                  loading={index === 0 ? 'eager' : 'lazy'} decoding="async" />
              </figure>
              <div className="chapter-copy">
                <p className="chapter-number">Chapter {index + 1}</p>
                <h2>{slide.rawCaption}</h2>
                <p className="chapter-body">{slide.rawBody}</p>
              </div>
            </li>
          ))}
        </ol>
        <footer className="reader-closing"><hr /><p>Made {monthLabel}</p></footer>
      </article>

      {cinemaOpen || autoOpenCinema ? (
        <Suspense fallback={<p className="hint" role="status">Opening slideshow…</p>}>
          <CinemaPlayer memoir={draft} slides={slides} initialIndex={0} soundOn={soundOn} onToggleSound={toggleSound} onClose={closeCinema} />
        </Suspense>
      ) : null}
    </section>
  )
}
