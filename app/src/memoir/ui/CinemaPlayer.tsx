import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { createPortal } from 'react-dom'
import type { MemoirSlide } from '../../../../packages/memoir-core/index.mjs'
import { SLIDE_BASE_MS, cardDurationMs, detailsLine, hasDayDetails, ownWordsSize, type DayDetails } from '../day-details.ts'
import { hasSystemModifier, isComposingKey, isDismissKey, isNamedKey, letterOf } from '../keys.ts'
import type { Memoir } from '../types.ts'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  PauseIcon,
  PlayIcon,
  VolumeHighIcon,
  VolumeMuteIcon,
  XIcon,
} from './icons.tsx'

type CinemaPlayerProps = {
  memoir: Memoir
  slides: MemoirSlide[]
  initialIndex?: number
  soundOn: boolean
  onToggleSound: () => void
  onClose: () => void
  /**
   * The day's own words, feeling and people. When there is anything in them the slideshow ends with one more card
   * that shows them (nothing is added when there is not). A sealed memoir passes none: it is never played.
   */
  details?: DayDetails
  /** The day's colour variables (`dayColourVars`), for the card. The overlay sits outside the Reader, so it does not inherit them. */
  dayStyle?: CSSProperties
}

const SPEED_OPTIONS = [0.75, 1, 1.35] as const

export function CinemaPlayer({
  memoir,
  slides,
  initialIndex = 0,
  soundOn,
  onToggleSound,
  onClose,
  details,
  dayStyle,
}: CinemaPlayerProps) {
  // The card for the day's own words, feeling and people comes after the photos, and only when there is something to say.
  const hasCard = details !== undefined && hasDayDetails(details)
  const total = slides.length + (hasCard ? 1 : 0)
  const [currentIndex, setCurrentIndex] = useState(() => Math.min(Math.max(0, initialIndex), Math.max(0, total - 1)))
  const [isPlaying, setIsPlaying] = useState(true)
  const [speedIdx, setSpeedIdx] = useState(1)
  const [elapsedRatio, setElapsedRatio] = useState(0)
  const overlayRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)
  const previousButtonRef = useRef<HTMLButtonElement>(null)
  const nextButtonRef = useRef<HTMLButtonElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const previousIndexRef = useRef(currentIndex)
  // True while the player itself is putting focus on the card, which is not the same as the person doing it.
  const movingFocusRef = useRef(false)
  // The step the card was focused or scrolled at: while the person is reading it, it does not move on by itself.
  const [focusedAt, setFocusedAt] = useState<number | null>(null)
  const [scrolledAt, setScrolledAt] = useState<number | null>(null)

  const speed = SPEED_OPTIONS[speedIdx] ?? 1
  // Past the last photo is the card (when there is one), which stays longer when it has words to read.
  const activeSlide = slides[currentIndex]
  const onCard = hasCard && currentIndex === slides.length
  const slideDurationMs = onCard && details ? cardDurationMs(details.ownWords, speed) : Math.round(SLIDE_BASE_MS / speed)
  const heldForReading = onCard && (focusedAt === currentIndex || scrolledAt === currentIndex)

  const goToIndex = (nextIndex: number) => {
    setElapsedRatio(0)
    setCurrentIndex(nextIndex)
  }

  // Play also lets go of a card that was held for having been scrolled, so it can never leave the show stuck.
  const togglePlaying = () => {
    setScrolledAt(null)
    setIsPlaying((playing) => !playing)
  }

  useEffect(() => {
    if (!isPlaying || !total || heldForReading) {
      return
    }

    let rafId = 0
    let lastTime = performance.now()
    let accumulated = elapsedRatio * slideDurationMs

    const tick = (now: number) => {
      const delta = now - lastTime
      lastTime = now
      accumulated += delta
      const nextRatio = Math.min(1, accumulated / slideDurationMs)

      if (nextRatio >= 1) {
        setElapsedRatio(0)
        setCurrentIndex((idx) => (idx + 1) % total)
        return
      }
      setElapsedRatio(nextRatio)
      rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
    // Intentionally drive RAF loop by slide change, play toggle, and speed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, isPlaying, slideDurationMs, total, heldForReading])

  // Before the paint: a key pressed the moment the slideshow is seen (Escape above all) must not be lost.
  useLayoutEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A key that belongs to an input method, or to the browser (Alt + Left is Back, Ctrl + Tab changes tab), is not ours.
      if (isComposingKey(event) || hasSystemModifier(event)) return
      if (isDismissKey(event)) {
        onClose()
      } else if (isNamedKey(event, 'Tab')) {
        // The app behind is inert; keep Tab inside the overlay as a backstop.
        const focusable = Array.from(
          overlayRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex="0"]') ?? [],
        )
        const first = focusable[0]
        const last = focusable[focusable.length - 1]
        if (!first || !last) {
          return
        }
        const active = document.activeElement
        if (!overlayRef.current?.contains(active)) {
          event.preventDefault()
          first.focus()
        } else if (event.shiftKey && active === first) {
          event.preventDefault()
          last.focus()
        } else if (!event.shiftKey && active === last) {
          event.preventDefault()
          first.focus()
        }
      } else if (isNamedKey(event, 'Space')) {
        // A focused control handles Space itself (Close, Play, speed, ...), and a card with more to read scrolls with it.
        const target = event.target instanceof Element ? event.target : null
        if (target?.closest('button, a, input, select, textarea')) return
        const card = target?.closest('.cinema-card')
        if (card && card.scrollHeight > card.clientHeight) return
        event.preventDefault()
        togglePlaying()
      } else if (isNamedKey(event, 'ArrowRight')) {
        setElapsedRatio(0)
        setCurrentIndex((idx) => (idx + 1) % total)
      } else if (isNamedKey(event, 'ArrowLeft')) {
        setElapsedRatio(0)
        setCurrentIndex((idx) => (idx - 1 + total) % total)
      } else if (letterOf(event) === 'm') {
        onToggleSound()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, onToggleSound, total])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [])

  // The card and the tap zones come and go with the step. When the element that had focus goes, so would focus (to <body>, outside the
  // dialog's reach): put it where the person is. Onto the card when they arrive at it from a tap zone, and onto Next or Previous
  // when they leave it by a key or the timer while it was focused. Focus that is still somewhere in the dialog is left alone.
  useLayoutEffect(() => {
    const before = previousIndexRef.current
    previousIndexRef.current = currentIndex
    if (before === currentIndex) return
    // Leaving a step forgets that it was being read: coming back to the card starts it afresh.
    setFocusedAt(null)
    setScrolledAt(null)
    if (!hasCard) return
    const active = document.activeElement
    if (active && active !== document.body) return
    if (currentIndex === slides.length) {
      movingFocusRef.current = true
      cardRef.current?.focus()
      movingFocusRef.current = false
    } else if (before === slides.length) {
      ;(currentIndex === before - 1 ? previousButtonRef : nextButtonRef).current?.focus()
    }
  }, [currentIndex, hasCard, slides.length])

  // Move focus into the overlay, make the app behind inert, and put everything back on close.
  useEffect(() => {
    // <body> is not worth returning to; the screen behind decides where focus goes then.
    const previouslyFocused = document.activeElement instanceof HTMLElement && document.activeElement !== document.body
      ? document.activeElement
      : null
    const appRoot = document.querySelector<HTMLElement>('.app')
    const addedInert = appRoot !== null && !appRoot.hasAttribute('inert')
    if (addedInert && appRoot) {
      appRoot.setAttribute('inert', '')
    }
    closeButtonRef.current?.focus()

    return () => {
      if (addedInert && appRoot) {
        appRoot.removeAttribute('inert')
      }
      if (previouslyFocused?.isConnected) {
        previouslyFocused.focus()
      }
    }
  }, [])

  if (total === 0) {
    return null
  }

  // With a card at the end the step after the last photo is not a photo, so the buttons say only which way they go.
  const previousLabel = hasCard ? 'Previous' : 'Previous photo'
  const nextLabel = hasCard ? 'Next' : 'Next photo'

  const songName = memoir.musicTrack?.kind === 'audio' ? memoir.musicTrack.name : null
  const soundLabel = soundOn
    ? songName ? (songName.length > 24 ? `${songName.slice(0, 23)}…` : songName) : 'Sound on'
    : songName ? 'Play song' : 'Sound off'

  const content = (
    <div ref={overlayRef} className="cinema-overlay" role="dialog" aria-modal="true" aria-label={`Slideshow for ${memoir.title}`}>
      <header className="cinema-hud-top">
        <div className="cinema-progress-segments" role="group" aria-label="Slideshow progress">
          {slides.map((slide, idx) => {
            const scale = idx < currentIndex ? 1 : idx === currentIndex ? elapsedRatio : 0
            return (
              <button
                key={slide.id}
                type="button"
                className="cinema-segment"
                onClick={() => goToIndex(idx)}
                aria-label={`Go to photo ${idx + 1}`}
              >
                <div className="cinema-segment-fill" style={{ transform: `scaleX(${scale})` }} />
              </button>
            )
          })}
          {hasCard ? (
            <button
              type="button"
              className="cinema-segment"
              onClick={() => goToIndex(slides.length)}
              aria-label="Go to the last card"
            >
              <div className="cinema-segment-fill" style={{ transform: `scaleX(${currentIndex === slides.length ? elapsedRatio : 0})` }} />
            </button>
          ) : null}
        </div>

        <div className="cinema-meta-bar">
          <span className="cinema-roll-label">
            {memoir.title} · {currentIndex + 1} of {total}
          </span>
          <button ref={closeButtonRef} type="button" className="cinema-btn" onClick={onClose} aria-label="Close slideshow">
            <XIcon aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
      </header>

      <div className="cinema-stage">
        {activeSlide ? (
          <img
            key={activeSlide.id}
            className={isPlaying ? 'cinema-photo' : 'cinema-photo is-paused'}
            src={activeSlide.asset.dataUrl}
            alt={activeSlide.rawCaption || `Photo ${currentIndex + 1}`}
          />
        ) : null}
        <div className="cinema-scrim" aria-hidden="true" />
        {activeSlide ? (
          <div className="cinema-tap-zones">
            <button
              type="button"
              aria-label={previousLabel}
              onClick={() => goToIndex((currentIndex - 1 + total) % total)}
            />
            <button
              type="button"
              aria-label={nextLabel}
              onClick={() => goToIndex((currentIndex + 1) % total)}
            />
          </div>
        ) : null}

        {activeSlide ? (
          activeSlide.rawCaption.trim() || activeSlide.rawBody.trim() ? (
            <div key={`sub-${activeSlide.id}`} className="cinema-subtitles">
              {activeSlide.rawCaption.trim() ? <h3>{activeSlide.rawCaption}</h3> : null}
              {activeSlide.rawBody.trim() ? <p>{activeSlide.rawBody}</p> : null}
            </div>
          ) : null
        ) : details ? (
          // Taller than the stage on a short screen or with large text: it scrolls, and the keyboard can reach it.
          <div
            key="day-card"
            ref={cardRef}
            className="cinema-card"
            style={dayStyle}
            role="region"
            aria-label="About this day"
            tabIndex={0}
            // Focus the player moved here holds the card only where its ring shows (keyboard use). After a click or a tap it would
            // stop the show for no reason the person can see.
            onFocus={(event) => {
              if (!movingFocusRef.current || event.currentTarget.matches(':focus-visible')) setFocusedAt(currentIndex)
            }}
            onPointerDown={() => setFocusedAt(currentIndex)}
            onBlur={() => setFocusedAt(null)}
            onScroll={() => setScrolledAt(currentIndex)}
          >
            {details.ownWords ? (
              <>
                <h3 className="cinema-card-label">In your words</h3>
                <p className={`cinema-card-words ${ownWordsSize(details.ownWords)}`} dir="auto">{details.ownWords}</p>
              </>
            ) : null}
            {detailsLine(details) ? <p className="cinema-card-line" dir="auto">{detailsLine(details)}</p> : null}
          </div>
        ) : null}
      </div>

      <footer className="cinema-controls">
        <button
          ref={previousButtonRef}
          type="button"
          className="cinema-btn"
          onClick={() => goToIndex((currentIndex - 1 + total) % total)}
          aria-label={previousLabel}
        >
          <ArrowLeftIcon aria-hidden="true" />
        </button>

        <button
          type="button"
          className="cinema-btn"
          onClick={togglePlaying}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          {isPlaying ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
          <span>{isPlaying ? 'Pause' : 'Play'}</span>
        </button>

        <button
          ref={nextButtonRef}
          type="button"
          className="cinema-btn"
          onClick={() => goToIndex((currentIndex + 1) % total)}
          aria-label={nextLabel}
        >
          <ArrowRightIcon aria-hidden="true" />
        </button>

        <button
          type="button"
          className="cinema-btn"
          onClick={() => setSpeedIdx((idx) => (idx + 1) % SPEED_OPTIONS.length)}
          aria-label={`Change speed, now ${speed}×`}
        >
          <span>{speed}×</span>
        </button>

        <button
          type="button"
          className="cinema-btn"
          onClick={onToggleSound}
          aria-label={songName && soundOn ? `${soundLabel}, pause song` : undefined}
        >
          {soundOn ? <VolumeHighIcon aria-hidden="true" /> : <VolumeMuteIcon aria-hidden="true" />}
          <span>{soundLabel}</span>
        </button>
      </footer>
    </div>
  )

  return typeof document !== 'undefined' ? createPortal(content, document.body) : content
}
