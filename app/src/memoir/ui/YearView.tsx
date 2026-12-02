import { useCallback, useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react'
import { dayColourVars, NEUTRAL_DAY } from '../day-colour.ts'
import { formatFullDay } from '../day-date.ts'
import type { Memoir } from '../types.ts'
import { adjacentYears, buildYear, resolveActiveYear, yearsWithEntries } from '../year.ts'
import { ArrowLeftIcon, ArrowRightIcon, XIcon } from './icons.tsx'
import { useDayColours } from './useDayColour.ts'

type YearViewProps = {
  memoirs: Memoir[]
  today: string
  onOpen: (memoir: Memoir) => void
}

function formatVoice(tone: string): string {
  const words = tone.replace(/[-_]+/g, ' ').trim()
  return words.charAt(0).toUpperCase() + words.slice(1)
}

export function YearView({ memoirs, today, onOpen }: YearViewProps) {
  const colours = useDayColours(memoirs)
  const years = useMemo(() => yearsWithEntries(memoirs), [memoirs])
  const [selectedYear, setSelectedYear] = useState<number | null>(null)
  const [chosenDay, setChosenDay] = useState<string | null>(null)
  const idPrefix = useId()
  const dialogRef = useRef<HTMLElement | null>(null)
  const firstChoiceRef = useRef<HTMLButtonElement | null>(null)
  const openerRef = useRef<HTMLButtonElement | null>(null)

  const activeYear = resolveActiveYear(years, selectedYear, today)
  const { previous: previousYear, next: nextYear } = adjacentYears(years, activeYear)
  const months = useMemo(() => buildYear(memoirs, activeYear), [memoirs, activeYear])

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

  const closeChooser = useCallback(() => {
    setChosenDay(null)
    const opener = openerRef.current
    openerRef.current = null
    opener?.focus()
  }, [])

  useEffect(() => {
    if (!chosenDayKey) return
    firstChoiceRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        closeChooser()
        return
      }
      if (event.key === 'Tab' && dialogRef.current) {
        const focusables = Array.from(
          dialogRef.current.querySelectorAll<HTMLElement>('button:not(:disabled)'),
        )
        if (focusables.length === 0) return
        const first = focusables[0]
        const last = focusables[focusables.length - 1]
        if (event.shiftKey) {
          if (document.activeElement === first || !dialogRef.current.contains(document.activeElement)) {
            event.preventDefault()
            last?.focus()
          }
        } else if (document.activeElement === last || !dialogRef.current.contains(document.activeElement)) {
          event.preventDefault()
          first?.focus()
        }
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [chosenDayKey, closeChooser])

  function handleSelectYear(year: number | null) {
    if (year === null) return
    setChosenDay(null)
    openerRef.current = null
    setSelectedYear(year)
  }

  function handleChooseMemoir(memoir: Memoir) {
    setChosenDay(null)
    openerRef.current = null
    onOpen(memoir)
  }

  return (
    <div className="year-view">
      <header className="year-header">
        <h2 className="year-title" aria-live="polite">{activeYear}</h2>
        <div className="year-nav" role="group" aria-label="Change year">
          <button
            type="button"
            className="icon-btn year-nav-btn"
            disabled={previousYear === null}
            onClick={() => handleSelectYear(previousYear)}
            aria-label={previousYear !== null ? `Previous year, ${previousYear}` : 'Previous year'}
          >
            <ArrowLeftIcon aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-btn year-nav-btn"
            disabled={nextYear === null}
            onClick={() => handleSelectYear(nextYear)}
            aria-label={nextYear !== null ? `Next year, ${nextYear}` : 'Next year'}
          >
            <ArrowRightIcon aria-hidden="true" />
          </button>
        </div>
      </header>

      <div className="year-months">
        {months.map((month) => {
          const monthHeadingId = `${idPrefix}-month-${month.key}`
          return (
            <section key={month.key} className="year-month" aria-labelledby={monthHeadingId}>
              <h3 id={monthHeadingId} className="year-month-name">{month.name}</h3>
              <div className="year-month-grid">
                {month.days.map((entry) => {
                  const isToday = entry.day === today
                  const firstMemoir = entry.memoirs[0]
                  if (!firstMemoir) {
                    return (
                      <div
                        key={entry.day}
                        className={isToday ? 'year-day is-today' : 'year-day'}
                        aria-hidden="true"
                      />
                    )
                  }
                  const colour = colours.get(firstMemoir.id) ?? NEUTRAL_DAY
                  const dateLabel = formatFullDay(entry.day) || entry.day
                  const isMultiple = entry.memoirs.length > 1
                  const label = isMultiple
                    ? `${firstMemoir.title} and ${entry.memoirs.length - 1} more, ${dateLabel}`
                    : `${firstMemoir.title}, ${dateLabel}`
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
                      aria-label={label}
                      aria-haspopup={isMultiple ? 'dialog' : undefined}
                      aria-expanded={isMultiple ? chosenDayKey === entry.day : undefined}
                      title={label}
                      onClick={(event) => {
                        if (isMultiple) {
                          openerRef.current = event.currentTarget
                          setChosenDay(entry.day)
                        } else {
                          onOpen(firstMemoir)
                        }
                      }}
                    >
                      <span className="year-day-num" aria-hidden="true">{entry.dayOfMonth}</span>
                    </button>
                  )
                })}
              </div>
            </section>
          )
        })}
      </div>

      {chosenDayEntry ? (
        <div
          className="dialog-backdrop"
          onClick={(event) => {
            if (event.target === event.currentTarget) closeChooser()
          }}
        >
          <section
            ref={dialogRef}
            className="dialog year-day-dialog"
            role="dialog"
            aria-modal="true"
            aria-labelledby={`${idPrefix}-day-dialog-title`}
          >
            <button
              type="button"
              className="icon-btn dialog-close"
              onClick={closeChooser}
              aria-label="Close"
            >
              <XIcon aria-hidden="true" />
            </button>
            <header className="dialog-header">
              <h2 id={`${idPrefix}-day-dialog-title`} className="dialog-title">
                {formatFullDay(chosenDayEntry.day) || chosenDayEntry.day}
              </h2>
            </header>
            <ul className="year-day-choices">
              {chosenDayEntry.memoirs.map((memoir, index) => {
                const choiceColour = colours.get(memoir.id) ?? NEUTRAL_DAY
                return (
                  <li key={memoir.id}>
                    <button
                      ref={index === 0 ? firstChoiceRef : undefined}
                      type="button"
                      className="year-day-choice day"
                      style={dayColourVars(choiceColour) as CSSProperties}
                      onClick={() => handleChooseMemoir(memoir)}
                    >
                      <span className="year-day-choice-swatch" aria-hidden="true" />
                      <span className="year-day-choice-copy">
                        <span className="year-day-choice-voice">{formatVoice(String(memoir.tone))}</span>
                        <span className="year-day-choice-title">{memoir.title}</span>
                      </span>
                    </button>
                  </li>
                )
              })}
            </ul>
          </section>
        </div>
      ) : null}
    </div>
  )
}
