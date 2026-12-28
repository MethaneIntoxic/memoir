import { useId, useMemo, useRef, useState } from 'react'
import { collectTrips, collectYears, type Collection, type CollectionKind, type TripChange } from '../collection.ts'
import { collectNames, type NameCount } from '../people-places.ts'
import type { Memoir } from '../types.ts'
import { BackIcon } from './icons.tsx'
import { TripDialog } from './TripDialog.tsx'

function Shelf({ title, kind, entries, onOpen }: { title: string; kind: CollectionKind; entries: NameCount[]; onOpen: (collection: Collection) => void }) {
  const id = useId()
  if (!entries.length) return null
  return (
    <section className="lookback-shelf" aria-labelledby={id}>
      <h2 id={id}>{title}</h2>
      <ul role="list">
        {entries.map(({ name, days }) => (
          <li key={name}>
            <button type="button" className="lookback-entry" onClick={() => onOpen({ kind, name })}>
              <strong>{name}</strong> <span>{days} {days === 1 ? 'day' : 'days'}</span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  )
}

/** Every trip, year, person and place there is a page for. */
export function LookBackScreen({ memoirs, today, onBack, onOpen, onSaveTrip }: {
  memoirs: Memoir[]
  today: string
  onBack: () => void
  onOpen: (collection: Collection) => void
  onSaveTrip: (change: TripChange) => Promise<boolean>
}) {
  const [makingTrip, setMakingTrip] = useState(false)
  const newTripRef = useRef<HTMLButtonElement>(null)
  const trips = useMemo(() => collectTrips(memoirs, today), [memoirs, today])
  const years = useMemo(() => collectYears(memoirs, today), [memoirs, today])
  const names = useMemo(() => collectNames(memoirs, today), [memoirs, today])

  return (
    <section className="screen is-page lookback-screen">
      <div className="reader-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}><BackIcon aria-hidden="true" /><span>Library</span></button>
        {years.length ? <button ref={newTripRef} type="button" className="btn btn-secondary btn-sm" aria-haspopup="dialog" onClick={() => setMakingTrip(true)}>New trip</button> : null}
      </div>
      <h1 className="screen-title" tabIndex={-1}>Look back</h1>
      {years.length ? null : <p>There's nothing to look back at yet.</p>}
      <Shelf title="Years" kind="year" entries={years} onOpen={onOpen} />
      <Shelf title="Trips" kind="trip" entries={trips} onOpen={onOpen} />
      <Shelf title="People" kind="people" entries={names.people} onOpen={onOpen} />
      <Shelf title="Places" kind="places" entries={names.places} onOpen={onOpen} />
      {makingTrip ? (
        <TripDialog memoirs={memoirs} today={today} trip={null} onSave={onSaveTrip}
          onClose={() => { setMakingTrip(false); window.requestAnimationFrame(() => newTripRef.current?.focus()) }} />
      ) : null}
    </section>
  )
}
