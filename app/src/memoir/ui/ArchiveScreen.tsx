import { memo, useMemo, useState, type ChangeEvent, type CSSProperties, type ReactNode } from 'react'
import { dayColourVars, NEUTRAL_DAY, type DayColour } from '../day-colour.ts'
import type { Memoir } from '../types.ts'
import { getSampleFilmRollPreview } from '../sample-roll.ts'
import { PlayIcon, TrashIcon } from './icons.tsx'
import { useDayColour, useDayColours } from './useDayColour.ts'

type ArchiveScreenProps = {
  archiveReady: boolean
  isEdgeAi?: boolean
  privacyNote: string
  memoirs: Memoir[]
  onCreate: () => void
  onOpen: (memoir: Memoir) => void
  onPlayCinema: (memoir: Memoir) => void
  onOpenSampleRoll: () => void
  onDeleteMemoir: (memoirId: string) => void
  onImport: (event: ChangeEvent<HTMLInputElement>) => void
}

const MAX_THUMBS = 4
const SAMPLE_TONE = 'romantic'

function parseDate(value: string): Date | null {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function formatFullDate(date: Date | null) {
  if (!date) return 'Saved memoir'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

function formatMonthDay(date: Date | null) {
  if (!date) return ''
  const month = date.toLocaleDateString(undefined, { month: 'long' })
  const weekday = date.toLocaleDateString(undefined, { weekday: 'long' })
  return `${month}, ${weekday}`
}

function formatVoice(tone: string) {
  const words = tone.replace(/[-_]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

type DiaryRowProps = {
  date: Date | null
  voice: string
  title: string
  summary: string
  photos: string[]
  colour: DayColour
  openLabel: string
  onOpen: () => void
  actions?: ReactNode
}

/** One entry in the day book: [date block | text | photos | actions]. */
function DiaryRow({ date, voice, title, summary, photos, colour, openLabel, onOpen, actions }: DiaryRowProps) {
  const thumbs = photos.slice(0, MAX_THUMBS)

  return (
    <article className="diary-row day" style={dayColourVars(colour) as CSSProperties}>
      <button type="button" className="diary-open" onClick={onOpen} aria-label={openLabel}>
        <span className="diary-date">
          <span className="diary-day">{date ? date.getDate() : '–'}</span>
          <span className="diary-month-day">{formatMonthDay(date)}</span>
        </span>
        <span className="diary-text">
          <span className="diary-voice">{voice}</span>
          <span className="diary-title">{title}</span>
          {summary ? <span className="diary-summary">{summary}</span> : null}
        </span>
        {thumbs.length > 0 ? (
          <span className="diary-photos" data-count={thumbs.length} aria-hidden="true">
            {thumbs.map((src, index) => (
              <img key={`${index}-${src.length}`} className="photo" src={src} alt="" loading="lazy" decoding="async" />
            ))}
          </span>
        ) : null}
      </button>
      {actions ? <div className="diary-actions">{actions}</div> : null}
    </article>
  )
}

const MemoirRow = memo(function MemoirRow({
  memoir,
  colour,
  onOpen,
  onPlayCinema,
  onDeleteMemoir,
}: {
  memoir: Memoir
  colour: DayColour
  onOpen: (memoir: Memoir) => void
  onPlayCinema: (memoir: Memoir) => void
  onDeleteMemoir: (memoirId: string) => void
}) {
  const date = parseDate(memoir.createdAt)
  const photos = memoir.assets.flatMap((asset) => (asset.dataUrl ? [asset.dataUrl] : []))

  return (
    <DiaryRow
      date={date}
      voice={formatVoice(String(memoir.tone))}
      title={memoir.title}
      summary={memoir.summary}
      photos={photos}
      colour={colour}
      openLabel={`Open ${memoir.title}, ${formatFullDate(date)}`}
      onOpen={() => onOpen(memoir)}
      actions={(
        <>
          <button type="button" className="icon-btn" onClick={() => onPlayCinema(memoir)} aria-label={`Play ${memoir.title}`}>
            <PlayIcon aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn is-danger" onClick={() => onDeleteMemoir(memoir.id)} aria-label={`Delete ${memoir.title}`}>
            <TrashIcon aria-hidden="true" />
          </button>
        </>
      )}
    />
  )
})

function EmptyArchive({
  archiveReady,
  privacyNote,
  onCreate,
  onOpenSampleRoll,
  onImport,
}: Pick<ArchiveScreenProps, 'archiveReady' | 'privacyNote' | 'onCreate' | 'onOpenSampleRoll' | 'onImport'>) {
  // Static preview data: no ids are generated while rendering (crypto.randomUUID is
  // missing on plain-HTTP origins). The real example is only built when it is opened.
  const [sample] = useState(getSampleFilmRollPreview)
  const [today] = useState(() => new Date())
  const colour = useDayColour(sample.assets)

  return (
    <div className="library-empty">
      <div className="library-hero">
        <h1>Your days, written down.</h1>
        <p className="library-lead" aria-live="polite">
          {archiveReady
            ? 'Pick 3 to 10 photos from one day. Memoir writes the story that goes with them.'
            : 'Opening your library…'}
        </p>
        <div className="library-actions">
          <button type="button" className="btn btn-primary btn-lg" onClick={onCreate}>Choose photos</button>
          <button type="button" className="btn btn-secondary btn-lg" onClick={onOpenSampleRoll}>See an example</button>
        </div>
        <label className="link-btn file-btn library-import">
          <span>or import a .memoir file</span>
          <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
        </label>
      </div>

      <div className="diary library-example">
        <DiaryRow
          date={today}
          voice={`Example · ${formatVoice(SAMPLE_TONE)}`}
          title={sample.title}
          summary={sample.leadCaption}
          photos={sample.assets.map((asset) => asset.dataUrl)}
          colour={colour}
          openLabel={`Open the example memoir, ${sample.title}`}
          onOpen={onOpenSampleRoll}
        />
      </div>

      <p className="library-privacy">{privacyNote}</p>
    </div>
  )
}

type MonthGroup = { key: string; label: string; memoirs: Memoir[] }

function groupByMonth(memoirs: Memoir[]): MonthGroup[] {
  const groups: MonthGroup[] = []
  for (const memoir of memoirs) {
    const date = parseDate(memoir.createdAt)
    const key = date ? `${date.getFullYear()}-${date.getMonth()}` : 'undated'
    const label = date ? date.toLocaleDateString(undefined, { month: 'long', year: 'numeric' }) : 'Undated'
    const last = groups[groups.length - 1]
    if (last && last.key === key) last.memoirs.push(memoir)
    else groups.push({ key, label, memoirs: [memoir] })
  }
  return groups
}

function timeOf(memoir: Memoir) {
  const time = new Date(memoir.createdAt).getTime()
  return Number.isNaN(time) ? 0 : time
}

export function ArchiveScreen({
  archiveReady,
  privacyNote,
  memoirs,
  onCreate,
  onOpen,
  onPlayCinema,
  onOpenSampleRoll,
  onDeleteMemoir,
  onImport,
}: ArchiveScreenProps) {
  const [query, setQuery] = useState('')
  const colours = useDayColours(memoirs)
  const visibleMemoirs = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    const matching = normalizedQuery
      ? memoirs.filter((memoir) =>
        memoir.title.toLowerCase().includes(normalizedQuery)
        || memoir.summary.toLowerCase().includes(normalizedQuery)
        || memoir.notes.toLowerCase().includes(normalizedQuery),
      )
      : memoirs
    return [...matching].sort((a, b) => timeOf(b) - timeOf(a))
  }, [memoirs, query])
  const groups = useMemo(() => groupByMonth(visibleMemoirs), [visibleMemoirs])
  const showMonths = groups.length > 1

  if (!archiveReady || memoirs.length === 0) {
    return (
      <section className="screen library-screen">
        <EmptyArchive archiveReady={archiveReady} privacyNote={privacyNote} onCreate={onCreate} onOpenSampleRoll={onOpenSampleRoll} onImport={onImport} />
      </section>
    )
  }

  return (
    <section className="screen library-screen">
      <header className="library-header">
        <div className="library-heading">
          <h1 className="screen-title">Library</h1>
          <p className="library-count">{memoirs.length} {memoirs.length === 1 ? 'memoir' : 'memoirs'}</p>
        </div>
        <label className="btn btn-secondary btn-sm file-btn">
          <span>Import</span>
          <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
        </label>
      </header>

      {memoirs.length >= 6 ? (
        <div className="library-search">
          <input className="input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search your memoirs" placeholder="Search your memoirs" />
        </div>
      ) : null}

      {visibleMemoirs.length === 0 ? (
        <div className="diary library-no-results">
          <p>No memoirs match “{query}”.</p>
          <button type="button" className="link-btn" onClick={() => setQuery('')}>Clear search</button>
        </div>
      ) : (
        <div className="diary">
          {groups.map((group) => (
            <section key={group.key} className="diary-group" aria-label={showMonths ? group.label : undefined}>
              {showMonths ? <h2 className="diary-month-label">{group.label}</h2> : null}
              <ul className="diary-rows">
                {group.memoirs.map((memoir) => (
                  <li key={memoir.id}>
                    <MemoirRow
                      memoir={memoir}
                      colour={colours.get(memoir.id) ?? NEUTRAL_DAY}
                      onOpen={onOpen}
                      onPlayCinema={onPlayCinema}
                      onDeleteMemoir={onDeleteMemoir}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ))}
        </div>
      )}
    </section>
  )
}
