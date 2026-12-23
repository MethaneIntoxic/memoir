import { Fragment, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import {
  COLLECTION_LABELS, collectionBook, collectionFigures, collectionSlides, collectionTitle, describeCollection, selectCollection,
  type Collection, type CollectionKind, type TripChange,
} from '../collection.ts'
import { NEUTRAL_DAY } from '../day-colour.ts'
import { memoirDay } from '../day-date.ts'
import type { NameCount } from '../people-places.ts'
import { MemoirSoundscape } from '../soundscape.ts'
import type { Memoir } from '../types.ts'
import { DiaryRow } from './ArchiveScreen.tsx'
import { BackIcon } from './icons.tsx'
import { TripDialog } from './TripDialog.tsx'
import { useDayColours } from './useDayColour.ts'

const CinemaPlayer = lazy(() => import('./CinemaPlayer.tsx').then((mod) => ({ default: mod.CinemaPlayer })))
const BookDialog = lazy(() => import('./MonthBookDialog.tsx').then((mod) => ({ default: mod.BookDialog })))

type CollectionScreenProps = {
  collection: Collection
  memoirs: Memoir[]
  today: string
  archiveReady: boolean
  /** The slideshow is open. The app owns this so that Back can close it. */
  playing: boolean
  includeStamp?: boolean
  onPlay: () => void
  onStopPlaying: () => void
  onBack: () => void
  onOpenMemoir: (memoir: Memoir) => void
  onOpenCollection: (collection: Collection) => void
  onSaveTrip: (change: TripChange) => Promise<boolean>
  onToast: (message: string, isError?: boolean) => void
}

function Figure({ label, kind, entries, onOpen }: { label: string; kind: CollectionKind; entries: NameCount[]; onOpen: (collection: Collection) => void }) {
  if (!entries.length) return null
  return (
    <div>
      <dt>{label}</dt>
      <dd>
        {entries.map(({ name, days }, index) => (
          <Fragment key={name}>
            {index ? ', ' : null}
            <button type="button" className="link-btn" onClick={() => onOpen({ kind, name })}>{name}</button> {days}
          </Fragment>
        ))}
      </dd>
    </div>
  )
}

/** The days of a trip, a person, a place or a year, on one page: what they were, the days themselves, a slideshow and a book. */
export function CollectionScreen({
  collection, memoirs, today, archiveReady, playing, includeStamp, onPlay, onStopPlaying, onBack, onOpenMemoir, onOpenCollection, onSaveTrip, onToast,
}: CollectionScreenProps) {
  const selected = useMemo(() => selectCollection(memoirs, collection, today), [memoirs, collection, today])
  const title = collectionTitle(memoirs, collection, today)
  const figures = useMemo(() => collectionFigures(selected, collection, today), [selected, collection, today])
  const slides = useMemo(() => (playing ? collectionSlides(selected, collection.kind) : []), [playing, selected, collection.kind])
  const book = useMemo(() => collectionBook(title, selected), [title, selected])
  const colours = useDayColours(selected)
  const [open, setOpen] = useState<'book' | 'trip' | null>(null)
  const bookRef = useRef<HTMLButtonElement>(null)
  const tripRef = useRef<HTMLButtonElement>(null)
  const playRef = useRef<HTMLButtonElement>(null)
  const soundscape = useRef<MemoirSoundscape | null>(null)
  const [soundOn, setSoundOn] = useState(false)
  const wasPlaying = useRef(false)

  useEffect(() => () => soundscape.current?.stop(), [])
  useEffect(() => {
    if (wasPlaying.current && !playing) playRef.current?.focus()
    wasPlaying.current = playing
  }, [playing])

  function toggleSound() {
    soundscape.current ??= new MemoirSoundscape()
    if (soundOn) soundscape.current.stop()
    const started = !soundOn && soundscape.current.start(selected[0]?.tone ?? 'diary')
    setSoundOn(started)
    if (!soundOn && !started) onToast('Could not play sound. Try again.', true)
  }

  function closeDialog(opener: typeof bookRef) {
    setOpen(null)
    window.requestAnimationFrame(() => opener.current?.focus())
  }

  return (
    <section className="screen is-page collection-screen">
      <div className="reader-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}><BackIcon aria-hidden="true" /><span>Look back</span></button>
        {selected.length ? (
          <>
            <button ref={playRef} type="button" className="btn btn-quiet btn-sm" onClick={onPlay}>Play</button>
            {collection.kind === 'trip' ? <button ref={tripRef} type="button" className="btn btn-quiet btn-sm" aria-haspopup="dialog" onClick={() => setOpen('trip')}>Change trip</button> : null}
            <button ref={bookRef} type="button" className="btn btn-secondary btn-sm" aria-haspopup="dialog" onClick={() => setOpen('book')}>Make a book</button>
          </>
        ) : null}
      </div>

      <header className="collection-cover">
        <p className="label">{COLLECTION_LABELS[collection.kind]}</p>
        <h1 tabIndex={-1}>{title}</h1>
        {selected.length ? <p className="reader-meta">{describeCollection(selected)}</p> : null}
        <div className="collection-strip" aria-hidden="true">
          {selected.map((memoir) => <span key={memoir.id} style={{ backgroundColor: (colours.get(memoir.id) ?? NEUTRAL_DAY).fill }} />)}
        </div>
      </header>

      {selected.length ? (
        <>
          <dl className="collection-figures">
            <Figure label="Trips" kind="trip" entries={figures.trips} onOpen={onOpenCollection} />
            <Figure label="With" kind="people" entries={figures.people} onOpen={onOpenCollection} />
            <Figure label="In" kind="places" entries={figures.places} onOpen={onOpenCollection} />
            {figures.feelings.length ? <div><dt>Felt</dt><dd>{figures.feelings.join(' · ')}</dd></div> : null}
          </dl>
          <ol className="diary diary-rows" role="list">
            {selected.map((memoir) => (
              <li key={memoir.id}>
                <DiaryRow day={memoirDay(memoir)} voice="" title={memoir.title} summary={memoir.summary}
                  photos={memoir.assets.map(({ dataUrl }) => dataUrl)} colour={colours.get(memoir.id) ?? NEUTRAL_DAY}
                  showYear={collection.kind !== 'year'} onOpen={() => onOpenMemoir(memoir)} />
              </li>
            ))}
          </ol>
        </>
      ) : <p role="status">{archiveReady ? 'There are no days here.' : 'Opening your library…'}</p>}

      {playing && slides.length ? (
        <Suspense fallback={<p className="hint" role="status">Opening slideshow…</p>}>
          <CinemaPlayer memoir={{ ...selected[0]!, title }} slides={slides} soundOn={soundOn} onToggleSound={toggleSound} onClose={onStopPlaying} />
        </Suspense>
      ) : null}
      {open === 'book' ? <Suspense fallback={null}><BookDialog book={book} includeStamp={includeStamp} onClose={() => closeDialog(bookRef)} /></Suspense> : null}
      {open === 'trip' ? <TripDialog memoirs={memoirs} today={today} trip={title} onSave={onSaveTrip} onClose={() => closeDialog(tripRef)} /> : null}
    </section>
  )
}
