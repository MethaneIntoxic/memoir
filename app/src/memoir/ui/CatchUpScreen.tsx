import { useId, useState, type ChangeEvent } from 'react'
import { MAX_CLIENT_ASSETS } from '../assets.ts'
import { describeDayProblem, formatFullDay, latestDay } from '../day-date.ts'
import { BackIcon } from './icons.tsx'
import type { CatchUp, CatchUpEntry } from './useCatchUp.ts'

function Day({ entry, busy, onToggleDay, onTogglePhoto, onDate }: {
  entry: CatchUpEntry
  busy: boolean
  onToggleDay: (on: boolean) => void
  onTogglePhoto: (photoId: string) => void
  onDate: (day: string) => void
}) {
  const [showAll, setShowAll] = useState(false)
  const [date, setDate] = useState('')
  const headingId = useId()
  const { day, photos, chosen, inLibrary, on } = entry
  const shown = showAll ? photos : photos.filter(({ id }) => chosen.has(id))
  const full = chosen.size >= MAX_CLIENT_ASSETS
  const name = day ? formatFullDay(day) : 'No date'
  return (
    <section className="catchup-day" aria-labelledby={headingId}>
      <div className="catchup-day-head">
        <h2 id={headingId}>{name}</h2>
        <p>{chosen.size} of {photos.length} {photos.length === 1 ? 'photo' : 'photos'}{inLibrary ? ' · Already in your library' : ''}</p>
        {day ? (
          <label className="catchup-add"><input type="checkbox" checked={on} disabled={busy} onChange={(event) => onToggleDay(event.target.checked)} aria-label={`Add ${name}`} /> Add</label>
        ) : (
          <div className="catchup-date">
            <label className="field"><span className="field-label">Day</span>
              <input className="input" type="date" max={latestDay()} value={date} disabled={busy} onChange={(event) => setDate(event.target.value)} />
            </label>
            <button type="button" className="btn btn-secondary btn-sm" disabled={busy || !date || describeDayProblem(date) !== null} onClick={() => onDate(date)}>Set day</button>
          </div>
        )}
      </div>
      <ul className="catchup-photos" role="list">
        {shown.map((photo) => (
          <li key={photo.id}>
            <button type="button" aria-pressed={chosen.has(photo.id)} disabled={busy || (full && !chosen.has(photo.id))} onClick={() => onTogglePhoto(photo.id)} aria-label={photo.file.name}>
              <img src={photo.url} alt="" loading="lazy" decoding="async" />
            </button>
          </li>
        ))}
      </ul>
      {photos.length > chosen.size || showAll ? (
        <button type="button" className="link-btn" aria-expanded={showAll} onClick={() => setShowAll(!showAll)} aria-label={`${showAll ? 'Show fewer' : `Show all ${photos.length}`} photos, ${name}`}>
          {showAll ? 'Show fewer' : `Show all ${photos.length}`} photos
        </button>
      ) : null}
    </section>
  )
}

/** Hundreds of photos at once: sorted into days, each of which becomes a memoir with no story yet. */
export function CatchUpScreen({ catchUp, ready, onBack }: { catchUp: CatchUp; ready: boolean; onBack: () => void }) {
  const { entries, sorting, adding } = catchUp
  const busy = sorting !== null || adding !== null
  const days = entries.filter((entry) => entry.on && entry.chosen.size > 0).length
  const status = sorting ? `Sorting ${sorting.done} of ${sorting.total} photos` : adding ? `Adding ${adding.done} of ${adding.total} days` : ''

  function choose(event: ChangeEvent<HTMLInputElement>) {
    const files = [...event.target.files ?? []]
    event.target.value = ''
    catchUp.addFiles(files)
  }

  return (
    <section className="screen is-page catchup-screen">
      <div className="reader-toolbar">
        <button type="button" className="btn btn-quiet btn-sm" onClick={onBack}><BackIcon aria-hidden="true" /><span>Library</span></button>
        {entries.length && !busy ? <button type="button" className="btn btn-quiet btn-sm" onClick={catchUp.clear}>Clear</button> : null}
      </div>
      <h1 className="screen-title" tabIndex={-1}>Add many days</h1>
      <label className="compose-dropzone catchup-drop file-btn" aria-disabled={busy}
        onDragOver={(event) => event.preventDefault()}
        onDrop={(event) => { event.preventDefault(); if (!busy) catchUp.addFiles([...event.dataTransfer.files]) }}>
        <strong>{entries.length ? 'Choose more photos' : 'Choose all your photos'}</strong>
        <span>{entries.length ? null : 'They are sorted into days.'}</span>
        <input type="file" accept="image/*" multiple disabled={busy} onChange={choose} aria-label="Choose photos to sort into days" />
      </label>
      {entries.map((entry) => (
        <Day key={entry.day || 'undated'} entry={entry} busy={busy} onToggleDay={(on) => catchUp.setDayOn(entry.day, on)}
          onTogglePhoto={(photoId) => catchUp.togglePhoto(entry, photoId)} onDate={catchUp.dateUndated} />
      ))}
      <p className={status ? 'catchup-status' : 'sr-only'} role="status">{status}</p>
      {busy || entries.length ? (
        <div className="catchup-actions">
          {busy
            ? <button type="button" className="btn btn-secondary btn-lg" onClick={catchUp.stop}>Stop</button>
            : <button type="button" className="btn btn-primary btn-lg" disabled={!days || !ready} onClick={catchUp.addDays}>{days ? `Add ${days} ${days === 1 ? 'day' : 'days'}` : 'Add days'}</button>}
        </div>
      ) : null}
    </section>
  )
}
