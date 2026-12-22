import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { MemoirSlide } from '../../../../packages/memoir-core/index.mjs'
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
}

const SPEED_OPTIONS = [0.75, 1, 1.35] as const

export function CinemaPlayer({
  memoir,
  slides,
  initialIndex = 0,
  soundOn,
  onToggleSound,
  onClose,
}: CinemaPlayerProps) {
  const [currentIndex, setCurrentIndex] = useState(() => Math.min(Math.max(0, initialIndex), Math.max(0, slides.length - 1)))
  const [isPlaying, setIsPlaying] = useState(true)
  const [speedIdx, setSpeedIdx] = useState(1)
  const [elapsedRatio, setElapsedRatio] = useState(0)
  const overlayRef = useRef<HTMLDivElement>(null)
  const closeButtonRef = useRef<HTMLButtonElement>(null)

  const speed = SPEED_OPTIONS[speedIdx] ?? 1
  const slideDurationMs = Math.round(5600 / speed)
  const activeSlide = slides[currentIndex] ?? slides[0]

  const goToIndex = (nextIndex: number) => {
    setElapsedRatio(0)
    setCurrentIndex(nextIndex)
  }

  useEffect(() => {
    if (!isPlaying || !slides.length) {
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
        setCurrentIndex((idx) => (idx + 1) % slides.length)
        return
      }
      setElapsedRatio(nextRatio)
      rafId = window.requestAnimationFrame(tick)
    }

    rafId = window.requestAnimationFrame(tick)
    return () => window.cancelAnimationFrame(rafId)
    // Intentionally drive RAF loop by slide change, play toggle, and speed
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentIndex, isPlaying, slideDurationMs, slides.length])

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      // A key that belongs to an input method, or to the browser (Alt + Left is Back, Ctrl + Tab changes tab), is not ours.
      if (isComposingKey(event) || hasSystemModifier(event)) return
      if (isDismissKey(event)) {
        onClose()
      } else if (isNamedKey(event, 'Tab')) {
        // The app behind is inert; keep Tab inside the overlay as a backstop.
        const focusable = Array.from(
          overlayRef.current?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [],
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
        // A focused control handles Space itself (Close, Play, speed, ...).
        if (event.target instanceof Element && event.target.closest('button, a, input, select, textarea')) {
          return
        }
        event.preventDefault()
        setIsPlaying((playing) => !playing)
      } else if (isNamedKey(event, 'ArrowRight')) {
        setElapsedRatio(0)
        setCurrentIndex((idx) => (idx + 1) % slides.length)
      } else if (isNamedKey(event, 'ArrowLeft')) {
        setElapsedRatio(0)
        setCurrentIndex((idx) => (idx - 1 + slides.length) % slides.length)
      } else if (letterOf(event) === 'm') {
        onToggleSound()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [onClose, onToggleSound, slides.length])

  useEffect(() => {
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    return () => {
      document.body.style.overflow = previousOverflow
    }
  }, [])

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

  if (!activeSlide) {
    return null
  }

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
        </div>

        <div className="cinema-meta-bar">
          <span className="cinema-roll-label">
            {memoir.title} · {currentIndex + 1} of {slides.length}
          </span>
          <button ref={closeButtonRef} type="button" className="cinema-btn" onClick={onClose} aria-label="Close slideshow">
            <XIcon aria-hidden="true" />
            <span>Close</span>
          </button>
        </div>
      </header>

      <div className="cinema-stage">
        <img
          key={activeSlide.id}
          className={isPlaying ? 'cinema-photo' : 'cinema-photo is-paused'}
          src={activeSlide.asset.dataUrl}
          alt={activeSlide.rawCaption}
        />
        <div className="cinema-scrim" aria-hidden="true" />
        <div className="cinema-tap-zones">
          <button
            type="button"
            aria-label="Previous photo"
            onClick={() => goToIndex((currentIndex - 1 + slides.length) % slides.length)}
          />
          <button
            type="button"
            aria-label="Next photo"
            onClick={() => goToIndex((currentIndex + 1) % slides.length)}
          />
        </div>

        <div key={`sub-${activeSlide.id}`} className="cinema-subtitles">
          <h3>{activeSlide.rawCaption}</h3>
          <p>{activeSlide.rawBody}</p>
        </div>
      </div>

      <footer className="cinema-controls">
        <button
          type="button"
          className="cinema-btn"
          onClick={() => goToIndex((currentIndex - 1 + slides.length) % slides.length)}
          aria-label="Previous photo"
        >
          <ArrowLeftIcon aria-hidden="true" />
        </button>

        <button
          type="button"
          className="cinema-btn"
          onClick={() => setIsPlaying((playing) => !playing)}
          aria-label={isPlaying ? 'Pause' : 'Play'}
        >
          {isPlaying ? <PauseIcon aria-hidden="true" /> : <PlayIcon aria-hidden="true" />}
          <span>{isPlaying ? 'Pause' : 'Play'}</span>
        </button>

        <button
          type="button"
          className="cinema-btn"
          onClick={() => goToIndex((currentIndex + 1) % slides.length)}
          aria-label="Next photo"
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
