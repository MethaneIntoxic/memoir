import { lazy, Suspense, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { isSealed, memoirName } from '../capsule.ts'
import { dayColourVars, NEUTRAL_DAY } from '../day-colour.ts'
import { filterByFeeling, sharedFeelingPhrase, type FeelingFilter } from '../feeling.ts'
import { filterByName, type NameFilter } from '../people-places.ts'
import type { Memoir } from '../types.ts'
import { selectMonthMemoirs } from '../month-book.ts'
import { adjacentYears, buildYear, formatYearDay, formatYearHeading, resolveActiveYear, yearsWithEntries } from '../year.ts'
import { ArrowLeftIcon, ArrowRightIcon, XIcon } from './icons.tsx'
import { keepTabInside } from './modal-focus.ts'
import { useDayColours } from './useDayColour.ts'

const MonthBookDialog = lazy(() => import('./MonthBookDialog.tsx').then((mod) => ({ default: mod.MonthBookDialog })))

type YearViewProps = {
  memoirs: Memoir[]
  today: string
  initialYear: number | null
  rememberYear: (year: number, day?: string) => void
  takeReturnDay: () => string | null
  /** Days whose memoirs do not have this feeling are shown empty. '' shows every day. */
  feelingFilter?: FeelingFilter
  /** The feeling select, placed by the Library so it sits with its other filters. */
  feelingControl?: ReactNode
  /** Resets the feeling filter to all feelings. */
  onClearFeeling?: () => void
  /** Days whose memoirs do not have this person or place are shown empty too. null shows every day. */
  nameFilter?: NameFilter | null
  /** The person or place select, placed by the Library next to the feeling select. */
  nameControl?: ReactNode
  /** Resets the person or place filter. */
  onClearName?: () => void
  chooserDay?: string | null
  onChooserChange?: (day: string | null) => void
  onOpen: (memoir: Memoir) => boolean | void
  onShowList: () => void
  includeExportStamp?: boolean
}

const dayNumber = new Intl.NumberFormat(undefined, { useGrouping: false })

function formatVoice(tone: string): string {
  const words = tone.replace(/[-_]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function YearView({ memoirs, today, initialYear, rememberYear, takeReturnDay, feelingFilter = '', feelingControl = null, onClearFeeling, nameFilter = null, nameControl = null, onClearName, chooserDay, onChooserChange, onOpen, onShowList, includeExportStamp = false }: YearViewProps) {
  const colours = useDayColours(memoirs)
  const [selectedYear, setSelectedYear] = useState(initialYear)
  const [localChooserDay, setLocalChooserDay] = useState<string | null>(null)
  const chosenDay = chooserDay === undefined ? localChooserDay : chooserDay
  const changeChooser = onChooserChange ?? setLocalChooserDay
  const chooserYear = chosenDay ? Number(chosenDay.slice(0, 4)) : null
  const idPrefix = useId()
  const viewRef = useRef<HTMLDivElement>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const firstChoiceRef = useRef<HTMLButtonElement | null>(null)
  const openerRef = useRef<HTMLButtonElement | null>(null)
  const bookOpenerRef = useRef<HTMLButtonElement | null>(null)
  const [bookMonth, setBookMonth] = useState<string | null>(null)

  const { months, previousYear, nextYear, yearHeading } = useMemo(() => {
    const years = yearsWithEntries(memoirs)
    const activeYear = resolveActiveYear(years, chooserYear ?? selectedYear, today)
    const { previous, next } = adjacentYears(years, activeYear)
    return {
      // The years come from every memoir so the filter never makes a year vanish; only the days are filtered.
      months: years.length > 0 ? buildYear(filterByName(filterByFeeling(memoirs, feelingFilter, today), nameFilter, today), activeYear) : [],
      previousYear: previous,
      nextYear: next,
      yearHeading: formatYearHeading(activeYear),
    }
  }, [memoirs, feelingFilter, nameFilter, chooserYear, selectedYear, today])

  const hasDaysThisYear = months.some((month) => month.days.some((entry) => entry.memoirs.length > 0))

  // A month gets a book only when the book has something to print, not merely a dated record.
  const bookMonths = useMemo(
    () => new Set(months.filter((month) => selectMonthMemoirs(memoirs, month.key, today).length > 0).map((month) => month.key)),
    [memoirs, months, today],
  )

  const chosenDayEntry = useMemo(() => {
    if (!chosenDay) return null
    for (const month of months) {
      for (const entry of month.days) {
        if (entry.day === chosenDay && entry.memoirs.length > 1) return entry
      }
    }
    return null
  }, [chosenDay, months])

  const chosenDayKey = chosenDayEntry?.day ?? null
  useEffect(() => {
    if (chosenDay && !chosenDayKey) changeChooser(null)
  }, [chosenDay, chosenDayKey, changeChooser])

  useEffect(() => {
    // The app resets scroll when the library opens.
    const frame = window.requestAnimationFrame(() => {
      const day = takeReturnDay()
      if (!day) return
      const button = viewRef.current?.querySelector<HTMLButtonElement>(`button[data-day="${day}"]`)
      const focusTarget = button ?? headingRef.current
      focusTarget?.focus()
    })
    return () => window.cancelAnimationFrame(frame)
  }, [takeReturnDay])

  useLayoutEffect(() => {
    const dialog = dialogRef.current
    if (chosenDayKey && dialog) {
      if (!dialog.open) {
        openerRef.current ??= viewRef.current?.querySelector<HTMLButtonElement>(`button[data-day="${chosenDayKey}"]`) ?? null
        dialog.showModal()
        firstChoiceRef.current?.focus()
      } else if (!dialog.contains(document.activeElement)) {
        firstChoiceRef.current?.focus()
      }
      return
    }
    if (dialog?.open) dialog.close()
    const opener = openerRef.current
    if (!opener) return
    openerRef.current = null
    const focusTarget = opener.isConnected ? opener : headingRef.current
    focusTarget?.focus()
  }, [chosenDayKey, chosenDayEntry])

  function closeMonthBook() {
    setBookMonth(null)
    const opener = bookOpenerRef.current
    bookOpenerRef.current = null
    // Wait for the dialog to unmount so it does not take focus back.
    window.requestAnimationFrame(() => {
      const target = opener?.isConnected ? opener : headingRef.current
      target?.focus()
    })
  }

  function handleSelectYear(year: number | null) {
    if (year === null) return
    rememberYear(year)
    setSelectedYear(year)
  }

  function openDayMemoir(memoir: Memoir, day: string) {
    if (onOpen(memoir) === false) return
    rememberYear(Number(day.slice(0, 4)), day)
    if (!onChooserChange) setLocalChooserDay(null)
  }

  if (months.length === 0) {
    return (
      <div className="year-view year-empty">
        <h2 ref={headingRef} tabIndex={-1}>Your memoirs have no dates.</h2>
        <button type="button" className="link-btn" onClick={onShowList}>Show list</button>
      </div>
    )
  }

  return (
    <div ref={viewRef} className="year-view">
      {feelingControl || nameControl ? <div className="library-search year-filter">{feelingControl}{nameControl}</div> : null}
      <header className="year-header">
        <h2 ref={headingRef} tabIndex={-1} className="year-title" aria-live="polite">{yearHeading}</h2>
        <div className="year-nav" role="group" aria-label="Change year">
          <button
            type="button"
            className="icon-btn year-nav-btn"
            disabled={previousYear === null}
            onClick={() => handleSelectYear(previousYear)}
            aria-label={previousYear !== null ? `Previous year, ${formatYearHeading(previousYear)}` : 'Previous year'}
          >
            <ArrowLeftIcon aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn year-nav-btn"
            disabled={nextYear === null}
            onClick={() => handleSelectYear(nextYear)}
            aria-label={nextYear !== null ? `Next year, ${formatYearHeading(nextYear)}` : 'Next year'}
          >
            <ArrowRightIcon aria-hidden="true" />
          </button>
        </div>
      </header>

      {(feelingFilter || nameFilter) && !hasDaysThisYear ? (
        <div className="library-no-results year-no-results">
          <p>
            {feelingFilter && nameFilter
              ? `No days with ${nameFilter.name} and feeling ${feelingFilter} this year.`
              : nameFilter ? `No days with ${nameFilter.name} this year.` : `No days with feeling ${feelingFilter} this year.`}
          </p>
          {onClearFeeling || onClearName ? (
            <button type="button" className="link-btn" onClick={() => { onClearFeeling?.(); onClearName?.() }}>
              {feelingFilter && nameFilter ? 'Clear filters' : 'Clear filter'}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="year-months">
        {months.map((month) => {
          const monthHeadingId = `${idPrefix}-month-${month.key}`
          const showGridOnMobile = today.startsWith(`${month.key}-`) || month.days.some((entry) => entry.memoirs.length > 0)
          return (
            <section key={month.key} className="year-month" aria-labelledby={monthHeadingId}>
              <div className="year-month-head">
                <h3 id={monthHeadingId} className="year-month-name">{month.name}</h3>
                {bookMonths.has(month.key) ? (
                  <button
                    type="button"
                    className="link-btn year-month-book"
                    aria-label={`Make month book for ${month.name} ${yearHeading}`}
                    aria-haspopup="dialog"
                    onClick={(event) => {
                      bookOpenerRef.current = event.currentTarget
                      setBookMonth(month.key)
                    }}
                  >
                    Make month book
                  </button>
                ) : null}
              </div>
              <div className={showGridOnMobile ? 'year-month-grid' : 'year-month-grid is-empty'}>
                {month.weekdayOffset > 0 ? (
                  <span aria-hidden="true" style={{ gridColumn: `span ${month.weekdayOffset}` }} />
                ) : null}
                {month.days.map((entry) => {
                  const isToday = entry.day === today
                  const firstMemoir = entry.memoirs[0]
                  if (!firstMemoir) {
                    return (
                      <div
                        key={entry.day}
                        className={isToday ? 'year-day is-today' : 'year-day'}
                        aria-current={isToday ? 'date' : undefined}
                        aria-hidden={isToday ? undefined : true}
                      >
                        {isToday ? <span className="sr-only">Today, {formatYearDay(entry.day)}</span> : null}
                      </div>
                    )
                  }
                  const colour = colours.get(firstMemoir.id) ?? NEUTRAL_DAY
                  const dateLabel = formatYearDay(entry.day)
                  const isMultiple = entry.memoirs.length > 1
                  // Several memoirs share one square: say the feeling only when they all agree.
                  // A sealed memoir is named by its seal, and keeps its feeling to itself.
                  const felt = sharedFeelingPhrase(entry.memoirs, today)
                  const firstName = memoirName(firstMemoir, today)
                  const label = (isMultiple
                    ? `${firstName} and ${entry.memoirs.length - 1} more, ${dateLabel}`
                    : `${firstName}, ${dateLabel}`) + (felt ? `, ${felt}` : '')
                  const classes = [
                    'year-day',
                    'year-day-btn',
                    'day',
                    isToday ? 'is-today' : '',
                    isMultiple ? 'is-multiple' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')

                  return (
                    <button
                      key={entry.day}
                      type="button"
                      className={classes}
                      style={dayColourVars(colour) as CSSProperties}
                      data-day={entry.day}
                      aria-label={label}
                      aria-current={isToday ? 'date' : undefined}
                      aria-haspopup={isMultiple ? 'dialog' : undefined}
                      aria-expanded={isMultiple ? chosenDayKey === entry.day : undefined}
                      title={label}
                      onClick={(event) => {
                        if (isMultiple) {
                          openerRef.current = event.currentTarget
                          setSelectedYear(Number(entry.day.slice(0, 4)))
                          changeChooser(entry.day)
                        } else {
                          openDayMemoir(firstMemoir, entry.day)
                        }
                      }}
                    >
                      <span className="year-day-num" aria-hidden="true">{dayNumber.format(entry.dayOfMonth)}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>

      {bookMonth ? (
        <Suspense fallback={null}>
          <MonthBookDialog month={bookMonth} memoirs={memoirs} includeStamp={includeExportStamp} onClose={closeMonthBook} />
        </Suspense>
      ) : null}

      <dialog
        ref={dialogRef}
        className="dialog year-day-dialog"
        aria-labelledby={`${idPrefix}-day-dialog-title`}
        onKeyDown={(event) => { keepTabInside(event.nativeEvent, event.currentTarget) }}
        onCancel={(event) => {
          event.preventDefault()
          changeChooser(null)
        }}
        onClose={(event) => {
          if (chosenDayKey && !event.currentTarget.open) changeChooser(null)
        }}
        onClick={(event) => {
          if (event.target !== event.currentTarget) return
          const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
          if (event.clientX < left || event.clientX >= right || event.clientY < top || event.clientY >= bottom) {
            changeChooser(null)
          }
        }}
      >
        {chosenDayEntry ? (
          <>
            <button
              type="button"
              className="icon-btn dialog-close"
              onClick={() => changeChooser(null)}
              aria-label="Close"
            >
              <XIcon aria-hidden="true" />
            </button>
            <header className="dialog-header">
              <h2 id={`${idPrefix}-day-dialog-title`} className="dialog-title">
                {formatYearDay(chosenDayEntry.day)}
              </h2>
            </header>
            <ul className="year-day-choices">
              {chosenDayEntry.memoirs.map((memoir, index) => {
                const choiceColour = colours.get(memoir.id) ?? NEUTRAL_DAY
                const choiceSealed = isSealed(memoir, today)
                return (
                  <li key={memoir.id}>
                    <button
                      ref={index === 0 ? firstChoiceRef : undefined}
                      type="button"
                      className="year-day-choice day"
                      style={dayColourVars(choiceColour) as CSSProperties}
                      onClick={() => openDayMemoir(memoir, chosenDayEntry.day)}
                    >
                      <span className="year-day-choice-swatch" aria-hidden="true" />
                      <span className="year-day-choice-copy">
                        {choiceSealed ? null : <span className="year-day-choice-voice">{formatVoice(String(memoir.tone))}</span>}
                        <span className="year-day-choice-title">{memoirName(memoir, today)}</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </>
        ) : null}
      </dialog>
    </div>
  )
}
