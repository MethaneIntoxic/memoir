import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type CSSProperties, type ReactNode, type Ref } from 'react'
import { describeSeal, isSealed } from '../capsule.ts'
import { dayColourVars, NEUTRAL_DAY, type DayColour } from '../day-colour.ts'
import {
  compareMemoirsNewestFirst,
  dayOfMonth,
  formatFullDay,
  formatMonthWeekday,
  formatMonthYear,
  memoirDay,
  todayDay,
} from '../day-date.ts'
import { feelingLabel, feelings, filterLibrary, hasAnyFeeling, type FeelingFilter } from '../feeling.ts'
import {
  collectNames,
  hasAnyNames,
  nameFilterValue,
  nameKey,
  parseNameFilterValue,
  type LibraryNames,
  type NameCount,
  type NameFilter,
} from '../people-places.ts'
import type { Collection } from '../collection.ts'
import type { Memoir } from '../types.ts'
import { getSampleFilmRollPreview } from '../sample-roll.ts'
import {
  entriesOnThisDay,
  readLibraryViewMode,
  writeLibraryViewMode,
  yearOfDay,
  type LibraryViewMode,
} from '../year.ts'
import { PlayIcon, TrashIcon } from './icons.tsx'
import { useDayColour, useDayColours } from './useDayColour.ts'
import { useToday } from './useToday.ts'
import { YearView } from './YearView.tsx'
import { LIBRARY_HEADING_ID } from '../storage-effects.ts'

type ArchiveScreenProps = {
  archiveReady: boolean
  chooserDay?: string | null
  onChooserChange?: (day: string | null) => void
  isEdgeAi?: boolean
  privacyNote: string
  memoirs: Memoir[]
  onCreate: () => void
  onOpen: (memoir: Memoir) => boolean | void
  onPlayCinema: (memoir: Memoir) => void
  onOpenSampleRoll: () => void
  onDeleteMemoir: (memoirId: string) => void
  onImport: (event: ChangeEvent<HTMLInputElement>) => void
  onLookBack: () => void
  /** Adding many photos at once, sorted into days. */
  onAddMany: () => void
  /** The page of a person or place. */
  onOpenCollection: (collection: Collection) => void
  includeExportStamp?: boolean
  /** A person or place to start filtered by (from a name in the Reader). Read once when the Library opens. */
  initialNameFilter?: NameFilter | null
  /** Called once the initial filter has been taken, so the app does not hand it over again. */
  onInitialNameFilterTaken?: () => void
}

const MAX_THUMBS = 4
const SAMPLE_TONE = 'romantic'
const EMPTY_MEMOIRS: Memoir[] = []

let rememberedViewMode: LibraryViewMode | undefined
let rememberedYear: number | null = null
let returnDay: string | null = null
// What the Library was filtered by, and the memoir opened from its list, so that coming back from a memoir finds the same list. In memory only.
let rememberedFilters: { query: string; feeling: FeelingFilter; name: NameFilter | null } = { query: '', feeling: '', name: null }
let returnMemoirId: string | null = null

function rememberYear(year: number, day: string | null = null) {
  rememberedYear = year
  returnDay = day
}

function takeReturnDay(): string | null {
  const day = returnDay
  returnDay = null
  return day
}

function formatVoice(tone: string) {
  const words = tone.replace(/[-_]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

type DiaryRowProps = {
  /** The row's day as YYYY-MM-DD, or '' when it has none. */
  day: string
  voice: string
  title: string
  summary: string
  photos: string[]
  colour: DayColour
  showYear?: boolean
  onOpen: () => void
  actions?: ReactNode
}

/** One entry in the day book: [date block | text | photos | actions]. */
export function DiaryRow({ day, voice, title, summary, photos, colour, showYear = false, onOpen, actions }: DiaryRowProps) {
  const thumbs = photos.slice(0, MAX_THUMBS)
  const year = showYear ? yearOfDay(day) : ''
  const ids = useId()
  const dateId = `${ids}-date`
  const titleId = `${ids}-title`

  return (
    <article className="diary-row day" style={dayColourVars(colour) as CSSProperties}>
      {/*
        The button is named by the date and the title, which is what a person says to pick the row ("click the harbour one"). The voice and
        the summary are ordinary text beside the button, not in it, so that its name can be short and still hold all the text it shows
        (WCAG 2.5.3), and a screen reader reaches them by swiping on (VoiceOver skips a description when "Speak hints" is off). The date
        block repeats the name, so it is hidden from them. The button's ::after covers the whole card, so a click anywhere on the card
        opens the memoir (library.css).
      */}
      <div className="diary-card">
        <span className="diary-date" id={dateId} aria-hidden="true">
          <span className="diary-day">{dayOfMonth(day) ?? '–'}</span>
          <span className="diary-date-meta">
            {year ? <span className="diary-year">{year}</span> : null}
            <span className="diary-month-day">{formatMonthWeekday(day)}</span>
            {/* The list shows no year unless the row asks for it, so the name says it. */}
            {!year && yearOfDay(day) ? <span className="sr-only"> {yearOfDay(day)}</span> : null}
          </span>
        </span>
        <span className="diary-text">
          {voice ? <span className="diary-voice">{voice}</span> : null}
          <button type="button" className="diary-open" onClick={onOpen} aria-labelledby={`${dateId} ${titleId}`}>
            <span className="diary-title" id={titleId}>{title}</span>
          </button>
          {summary ? <span className="diary-summary">{summary}</span> : null}
        </span>
        {thumbs.length > 0 ? (
          <span className="diary-photos" data-count={thumbs.length} aria-hidden="true">
            {thumbs.map((src, index) => (
              <img key={`${index}-${src.length}`} className="photo" src={src} alt="" loading="lazy" decoding="async" />
            ))}
          </span>
        ) : null}
      </div>
      {actions ? <div className="diary-actions">{actions}</div> : null}
    </article>
  )
}

const MemoirRow = memo(function MemoirRow({
  memoir,
  colour,
  today,
  showYear = false,
  onOpen,
  onPlayCinema,
  onDeleteMemoir,
}: {
  memoir: Memoir
  colour: DayColour
  today: string
  showYear?: boolean
  onOpen: (memoir: Memoir) => void
  onPlayCinema: (memoir: Memoir) => void
  onDeleteMemoir: (memoirId: string) => void
}) {
  const day = memoirDay(memoir)

  // A sealed memoir keeps the date and its colour. Its words, photos and Play stay hidden until it opens.
  if (isSealed(memoir, today)) {
    return (
      <DiaryRow
        day={day}
        voice=""
        title={describeSeal(memoir)}
        summary=""
        photos={[]}
        colour={colour}
        showYear={showYear}
        onOpen={() => onOpen(memoir)}
        actions={(
          <button type="button" className="icon-btn is-danger" onClick={() => onDeleteMemoir(memoir.id)} aria-label={`Delete sealed memoir, ${formatFullDay(day) || 'saved memoir'}`}>
            <TrashIcon aria-hidden="true" />
          </button>
        )}
      />
    )
  }

  const photos = memoir.assets.flatMap((asset) => (asset.dataUrl ? [asset.dataUrl] : []))

  return (
    <DiaryRow
      day={day}
      voice={formatVoice(String(memoir.tone))}
      title={memoir.title}
      summary={memoir.summary}
      photos={photos}
      colour={colour}
      showYear={showYear}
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
  headingRef,
  privacyNote,
  onCreate,
  onOpenSampleRoll,
  onImport,
  onAddMany,
}: Pick<ArchiveScreenProps, 'archiveReady' | 'privacyNote' | 'onCreate' | 'onOpenSampleRoll' | 'onImport' | 'onAddMany'> & {
  headingRef: Ref<HTMLHeadingElement>
}) {
  // Static preview data: no ids are generated while rendering (crypto.randomUUID is
  // missing on plain-HTTP origins). The real example is only built when it is opened.
  const [sample] = useState(getSampleFilmRollPreview)
  const [today] = useState(todayDay)
  const colour = useDayColour(sample.assets)

  return (
    <div className="library-empty">
      <div className="library-hero">
        <h1 ref={headingRef} tabIndex={-1}>Your days, written down.</h1>
        <p className="library-lead" aria-live="polite">
          {archiveReady
            ? 'Pick 3 to 10 photos from one day. Memoir writes the story that goes with them.'
            : 'Opening your library…'}
        </p>
        <div className="library-actions">
          <button type="button" className="btn btn-primary btn-lg" onClick={onCreate}>Choose photos</button>
          <button type="button" className="btn btn-secondary btn-lg" onClick={onOpenSampleRoll}>See an example</button>
        </div>
        <div className="library-more">
          <button type="button" className="link-btn library-import" onClick={onAddMany}>Add many days at once</button>
          <label className="link-btn file-btn library-import">
            <span>Import a .memoir file</span>
            <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
          </label>
        </div>
      </div>

      <div className="diary library-example">
        <DiaryRow
          day={today}
          voice={`Example · ${formatVoice(SAMPLE_TONE)}`}
          title={sample.title}
          summary={sample.leadCaption}
          photos={sample.assets.map((asset) => asset.dataUrl)}
          colour={colour}
          onOpen={onOpenSampleRoll}
        />
      </div>

      <p className="library-privacy">{privacyNote}</p>
    </div>
  )
}

/** A select for the feeling filter. Words only; feelings never get a colour. */
function FeelingSelect({ value, onChange }: { value: FeelingFilter; onChange: (value: FeelingFilter) => void }) {
  return (
    <select
      className="input library-feeling"
      value={value}
      aria-label="Filter by feeling"
      onChange={(event) => onChange(event.target.value as FeelingFilter)}
    >
      <option value="">All feelings</option>
      {feelings.map((word) => <option key={word} value={word}>{feelingLabel(word)}</option>)}
    </select>
  )
}

function dayCount(entry: NameCount): string {
  return `${entry.days} ${entry.days === 1 ? 'day' : 'days'}`
}

/** A select for people and places, each with how many days it is on. Words only; no colour. */
function NameSelect({ names, value, onChange }: { names: LibraryNames; value: NameFilter | null; onChange: (value: NameFilter | null) => void }) {
  return (
    <select
      className="input library-feeling"
      value={nameFilterValue(value)}
      aria-label="Filter by person or place"
      onChange={(event) => onChange(parseNameFilterValue(event.target.value))}
    >
      <option value="">All people and places</option>
      {names.people.length > 0 ? (
        <optgroup label="People">
          {names.people.map((entry) => <option key={entry.name} value={nameFilterValue({ kind: 'people', name: entry.name })}>{entry.name} ({dayCount(entry)})</option>)}
        </optgroup>
      ) : null}
      {names.places.length > 0 ? (
        <optgroup label="Places">
          {names.places.map((entry) => <option key={entry.name} value={nameFilterValue({ kind: 'places', name: entry.name })}>{entry.name} ({dayCount(entry)})</option>)}
        </optgroup>
      ) : null}
    </select>
  )
}

function noMatchText(query: string, feeling: FeelingFilter, name: NameFilter | null): string {
  const withName = name ? ` with ${name.name}` : ''
  if (query && feeling) return `No memoirs match “${query}”${withName} with feeling ${feeling}.`
  if (query) return `No memoirs match “${query}”${withName}.`
  if (feeling) return `No memoirs${withName} with feeling ${feeling}.`
  if (name) return `No memoirs with ${name.name}.`
  return `No memoirs match “${query}”.`
}

type MonthGroup = { key: string; label: string; memoirs: Memoir[] }

function groupByMonth(memoirs: Memoir[]): MonthGroup[] {
  const groups: MonthGroup[] = []
  for (const memoir of memoirs) {
    const day = memoirDay(memoir)
    const key = day ? day.slice(0, 7) : 'undated'
    const label = formatMonthYear(day) || 'Undated'
    const last = groups[groups.length - 1]
    if (last && last.key === key) last.memoirs.push(memoir)
    else groups.push({ key, label, memoirs: [memoir] })
  }
  return groups
}

export function ArchiveScreen({
  archiveReady,
  chooserDay,
  onChooserChange,
  privacyNote,
  memoirs,
  onCreate,
  onOpen,
  onPlayCinema,
  onOpenSampleRoll,
  onDeleteMemoir,
  onImport,
  onLookBack,
  onAddMany,
  onOpenCollection,
  includeExportStamp,
  initialNameFilter = null,
  onInitialNameFilterTaken,
}: ArchiveScreenProps) {
  const [query, setQuery] = useState(() => (initialNameFilter ? '' : rememberedFilters.query))
  // A name picked in the Reader starts a search of its own: it is not added to the last one.
  const [feelingFilter, setFeelingFilter] = useState<FeelingFilter>(() => (initialNameFilter ? '' : rememberedFilters.feeling))
  const [nameFilter, setNameFilter] = useState<NameFilter | null>(() => initialNameFilter ?? rememberedFilters.name)
  useEffect(() => {
    if (initialNameFilter) onInitialNameFilterTaken?.()
    // Once, when the Library opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])
  const [preferredViewMode, setViewMode] = useState(() => rememberedViewMode ?? readLibraryViewMode())
  const viewMode = chooserDay ? 'year' : preferredViewMode
  const today = useToday()
  const onThisDayHeadingId = useId()
  const listButtonRef = useRef<HTMLButtonElement>(null)
  const emptyHeadingRef = useRef<HTMLHeadingElement>(null)
  const yearViewWasVisible = useRef(false)
  const hasMemoirs = archiveReady && memoirs.length > 0

  useLayoutEffect(() => {
    rememberedViewMode = preferredViewMode
    if (yearViewWasVisible.current && !hasMemoirs) emptyHeadingRef.current?.focus()
    if (!hasMemoirs || viewMode === 'list') returnDay = null
    if (!hasMemoirs) rememberedYear = null
    yearViewWasVisible.current = hasMemoirs && viewMode === 'year'
  }, [hasMemoirs, preferredViewMode, viewMode])

  useEffect(() => {
    if (chooserDay && !hasMemoirs) onChooserChange?.(null)
  }, [chooserDay, hasMemoirs, onChooserChange])

  const searchAvailable = memoirs.length >= 6
  if (!searchAvailable && query !== '') setQuery('')
  const activeQuery = searchAvailable ? query.trim() : ''
  const isSearching = activeQuery.length > 0
  const colours = useDayColours(viewMode === 'list' ? memoirs : EMPTY_MEMOIRS)
  const feelingsAvailable = hasAnyFeeling(memoirs, today)
  if (!feelingsAvailable && feelingFilter !== '') setFeelingFilter('')
  const activeFeeling: FeelingFilter = feelingsAvailable ? feelingFilter : ''
  const names = useMemo(() => collectNames(memoirs, today), [memoirs, today])
  const namesAvailable = hasAnyNames(memoirs, today)
  // A name nobody uses any more (the memoir was edited or deleted) filters nothing. The list's own spelling is used.
  const shownName = useMemo<NameFilter | null>(() => {
    const found = nameFilter ? names[nameFilter.kind].find((entry) => nameKey(entry.name) === nameKey(nameFilter.name)) : undefined
    return nameFilter && found ? { kind: nameFilter.kind, name: found.name } : null
  }, [nameFilter, names])
  // A filter that is hidden is dropped, so it cannot come back by itself when its name reappears.
  if (nameFilter !== null && shownName === null) setNameFilter(null)
  const isFiltering = isSearching || activeFeeling !== '' || shownName !== null
  const visibleMemoirs = useMemo(
    () => filterLibrary(memoirs, activeQuery, activeFeeling, today, shownName).sort(compareMemoirsNewestFirst),
    [memoirs, activeQuery, activeFeeling, today, shownName],
  )
  const groups = useMemo(() => groupByMonth(visibleMemoirs), [visibleMemoirs])
  const onThisDayMemoirs = useMemo(() => entriesOnThisDay(memoirs, today), [memoirs, today])
  const showMonths = groups.length > 1

  useEffect(() => {
    rememberedFilters = { query: activeQuery, feeling: activeFeeling, name: shownName }
  }, [activeQuery, activeFeeling, shownName])

  // Back from a memoir: the focus goes to the row it was opened from, so the keyboard carries on from there.
  const listRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!archiveReady) return
    const id = returnMemoirId
    returnMemoirId = null
    if (id === null || viewMode !== 'list' || (document.activeElement && document.activeElement !== document.body)) return
    const row = [...(listRef.current?.querySelectorAll<HTMLElement>('[data-memoir-id]') ?? [])].find((item) => item.dataset.memoirId === id)
    row?.querySelector<HTMLElement>('.diary-open')?.focus({ preventScroll: true })
  }, [archiveReady, viewMode])

  const openFromList = useCallback((memoir: Memoir) => {
    if (onOpen(memoir) !== false) returnMemoirId = memoir.id
  }, [onOpen])

  function selectViewMode(next: LibraryViewMode) {
    setViewMode(next)
    writeLibraryViewMode(next)
  }

  if (!hasMemoirs) {
    return (
      <section className="screen library-screen">
        <EmptyArchive archiveReady={archiveReady} headingRef={emptyHeadingRef} privacyNote={privacyNote} onCreate={onCreate} onOpenSampleRoll={onOpenSampleRoll} onImport={onImport} onAddMany={onAddMany} />
      </section>
    )
  }

  return (
    <section className="screen library-screen">
      <header className="library-header">
        <div className="library-heading">
          <h1 id={LIBRARY_HEADING_ID} className="screen-title" tabIndex={-1}>Library</h1>
          <p className="library-count" role="status">
            {isFiltering && viewMode === 'list' ? `${visibleMemoirs.length} of ` : ''}{memoirs.length} {memoirs.length === 1 ? 'memoir' : 'memoirs'}
          </p>
        </div>
        <div className="library-controls">
          <div className="library-view-switch" role="group" aria-label="Library view">
            <button
              ref={listButtonRef}
              type="button"
              className="library-view-btn"
              aria-pressed={viewMode === 'list'}
              onClick={() => selectViewMode('list')}
            >
              List
            </button>
            <button
              type="button"
              className="library-view-btn"
              aria-pressed={viewMode === 'year'}
              onClick={() => selectViewMode('year')}
            >
              Year
            </button>
          </div>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onLookBack}>Look back</button>
          <button type="button" className="btn btn-secondary btn-sm" onClick={onAddMany}>Add many days</button>
          <label className="btn btn-secondary btn-sm file-btn">
            <span>Import</span>
            <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
          </label>
        </div>
      </header>

      {viewMode === 'year' ? (
        <YearView
          memoirs={memoirs}
          today={today}
          initialYear={rememberedYear}
          rememberYear={rememberYear}
          takeReturnDay={takeReturnDay}
          feelingFilter={activeFeeling}
          onClearFeeling={() => setFeelingFilter('')}
          feelingControl={feelingsAvailable ? <FeelingSelect value={activeFeeling} onChange={setFeelingFilter} /> : null}
          nameFilter={shownName}
          onClearName={() => setNameFilter(null)}
          nameControl={namesAvailable ? <NameSelect names={names} value={shownName} onChange={setNameFilter} /> : null}
          chooserDay={chooserDay}
          onChooserChange={onChooserChange}
          onOpen={onOpen}
          includeExportStamp={includeExportStamp}
          onShowList={() => {
            selectViewMode('list')
            listButtonRef.current?.focus()
          }}
        />
      ) : (
        <>
          {searchAvailable || feelingsAvailable || namesAvailable ? (
            <div className="library-search">
              {searchAvailable ? (
                <input className="input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search your memoirs" placeholder="Search your memoirs" />
              ) : null}
              {feelingsAvailable ? <FeelingSelect value={activeFeeling} onChange={setFeelingFilter} /> : null}
              {namesAvailable ? <NameSelect names={names} value={shownName} onChange={setNameFilter} /> : null}
            </div>
          ) : null}

          {shownName ? (
            <p className="library-collection-link">
              <button type="button" className="link-btn" onClick={() => onOpenCollection(shownName)}>
                {shownName.kind === 'people' ? `Look back at days with ${shownName.name}` : `Look back at days in ${shownName.name}`}
              </button>
            </p>
          ) : null}

          {!isFiltering && onThisDayMemoirs.length > 0 ? (
            <section className="on-this-day" aria-labelledby={onThisDayHeadingId}>
              <h2 id={onThisDayHeadingId} className="on-this-day-heading">On this day</h2>
              <ul className="diary-rows">
                {onThisDayMemoirs.map((memoir) => (
                  <li key={memoir.id}>
                    <MemoirRow
                      memoir={memoir}
                      colour={colours.get(memoir.id) ?? NEUTRAL_DAY}
                      today={today}
                      showYear
                      onOpen={openFromList}
                      onPlayCinema={onPlayCinema}
                      onDeleteMemoir={onDeleteMemoir}
                    />
                  </li>
                ))}
              </ul>
            </section>
          ) : null}

          {visibleMemoirs.length === 0 ? (
            <div className="diary library-no-results">
              <p>{noMatchText(activeQuery, activeFeeling, shownName)}</p>
              <button type="button" className="link-btn" onClick={() => { setQuery(''); setFeelingFilter(''); setNameFilter(null) }}>
                {[isSearching, activeFeeling !== '', shownName !== null].filter(Boolean).length > 1
                  ? 'Clear filters'
                  : isSearching ? 'Clear search' : 'Clear filter'}
              </button>
            </div>
          ) : (
            <div className="diary" ref={listRef}>
              {groups.map((group) => (
                <section key={group.key} className="diary-group" aria-label={showMonths ? group.label : undefined}>
                  {showMonths ? <h2 className="diary-month-label">{group.label}</h2> : null}
                  <ul className="diary-rows">
                    {group.memoirs.map((memoir) => (
                      <li key={memoir.id} data-memoir-id={memoir.id}>
                        <MemoirRow
                          memoir={memoir}
                          colour={colours.get(memoir.id) ?? NEUTRAL_DAY}
                          today={today}
                          onOpen={openFromList}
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
        </>
      )}
    </section>
  )
}
