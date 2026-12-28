import { useEffect, useMemo, useRef, useState } from 'react'
import { MAX_CLIENT_ASSETS, sanitizeImage } from '../assets.ts'
import { choosePhotos, groupByDay, photoKey, sortPhotos, type CatchUpPhoto } from '../catch-up.ts'
import { memoirDay } from '../day-date.ts'
import { createHandwrittenMemoir } from '../document.ts'
import { createId } from '../ids.ts'
import type { Asset, Memoir } from '../types.ts'

/** Days are saved a few at a time, so that stopping (or a full device) keeps what was already added. */
const DAYS_PER_SAVE = 5

type Progress = { done: number; total: number }

export type CatchUpEntry = {
  day: string
  photos: CatchUpPhoto[]
  /** The photos that go in. */
  chosen: ReadonlySet<string>
  /** The library already has a memoir for this day. */
  inLibrary: boolean
  on: boolean
}

export type CatchUp = {
  entries: CatchUpEntry[]
  sorting: Progress | null
  adding: Progress | null
  addFiles: (files: File[]) => void
  setDayOn: (day: string, on: boolean) => void
  togglePhoto: (entry: CatchUpEntry, photoId: string) => void
  /** Gives the photos with no date a day. */
  dateUndated: (day: string) => void
  addDays: () => void
  /** Stops after the day being worked on, and keeps the days that are ready. */
  stop: () => void
  /** Stops at once and adds nothing more: the library is being deleted. */
  cancel: () => void
  clear: () => void
}

/** The photos being sorted live in the app, not on the screen, so leaving it and coming back finds them (and the work going on). */
export function useCatchUp({ memoirs, save, describeError, onDone }: {
  memoirs: Memoir[]
  /** Asks `isWanted` right before it writes, and says whether it wrote. */
  save: (days: Memoir[], isWanted: () => boolean) => Promise<boolean>
  describeError: (error: unknown) => string
  onDone: (message: string, isError: boolean) => void
}): CatchUp {
  const [photos, setPhotos] = useState<CatchUpPhoto[]>([])
  const [dayChoices, setDayChoices] = useState<ReadonlyMap<string, boolean>>(() => new Map())
  const [photoChoices, setPhotoChoices] = useState<ReadonlyMap<string, ReadonlySet<string>>>(() => new Map())
  const [sorting, setSorting] = useState<Progress | null>(null)
  const [adding, setAdding] = useState<Progress | null>(null)
  const work = useRef<AbortController | null>(null)
  const cancelled = useRef(new WeakSet<AbortController>())

  const entries = useMemo(() => {
    const written = new Set(memoirs.map(memoirDay))
    return groupByDay(photos).map(({ day, photos: list }): CatchUpEntry => {
      const inLibrary = day !== '' && written.has(day)
      return { day, photos: list, chosen: photoChoices.get(day) ?? choosePhotos(list), inLibrary, on: day !== '' && (dayChoices.get(day) ?? !inLibrary) }
    })
  }, [photos, memoirs, dayChoices, photoChoices])

  useEffect(() => () => work.current?.abort(), [])

  function drop(ids: ReadonlySet<string>) {
    setPhotos((now) => now.filter((photo) => {
      if (!ids.has(photo.id)) return true
      URL.revokeObjectURL(photo.url)
      return false
    }))
  }

  async function addFiles(files: File[]) {
    if (work.current || !files.length) return
    const have = new Set(photos.map(({ file }) => photoKey(file)))
    const fresh = files.filter((file) => !have.has(photoKey(file)) && have.add(photoKey(file)))
    const controller = new AbortController()
    work.current = controller
    setSorting({ done: 0, total: fresh.length })
    const found = await sortPhotos(fresh, {
      makeId: createId, makeUrl: (file) => URL.createObjectURL(file), signal: controller.signal,
      onProgress: (done, total) => setSorting({ done, total }),
    })
    work.current = null
    setSorting(null)
    setPhotos((now) => [...now, ...found])
    if (!found.length && fresh.length && !controller.signal.aborted) onDone('Those files are not photos.', true)
  }

  async function addDays() {
    if (work.current) return
    // The earliest first, and one that has nothing chosen has nothing to add.
    const days = entries.filter((entry) => entry.on && entry.chosen.size > 0).reverse()
    if (!days.length) return
    const controller = new AbortController()
    work.current = controller
    setAdding({ done: 0, total: days.length })
    let added = 0
    let unreadable = 0
    let problem = ''
    let ready: Array<{ memoir: Memoir; entry: CatchUpEntry }> = []
    try {
      for (const [index, entry] of days.entries()) {
        if (controller.signal.aborted) break
        const assets: Asset[] = []
        // One at a time: a phone holds a full-size photo in memory while it is made smaller.
        for (const photo of entry.photos) {
          if (!entry.chosen.has(photo.id)) continue
          try {
            assets.push(await sanitizeImage(photo.file))
          } catch {
            unreadable += 1
          }
        }
        if (assets.length) ready.push({ entry, memoir: createHandwrittenMemoir({ assets, notes: '', musicCue: '', dayDate: entry.day }) })
        if (ready.length && (ready.length >= DAYS_PER_SAVE || index === days.length - 1 || controller.signal.aborted)) {
          if (!await save(ready.map(({ memoir }) => memoir), () => !cancelled.current.has(controller))) break
          added += ready.length
          drop(new Set(ready.flatMap((item) => item.entry.photos.map(({ id }) => id))))
          ready = []
        }
        setAdding({ done: index + 1, total: days.length })
      }
    } catch (error) {
      problem = describeError(error)
    }
    work.current = null
    setAdding(null)
    // What stopped it has its own message.
    if (cancelled.current.has(controller)) return
    const count = `Added ${added} ${added === 1 ? 'day' : 'days'}`
    const missed = unreadable ? ` ${unreadable} ${unreadable === 1 ? "photo couldn't" : "photos couldn't"} be opened.` : ''
    if (problem) onDone(added ? `${count}. ${problem}` : problem, true)
    else onDone(missed ? `${count}.${missed}` : count, missed !== '')
  }

  return {
    entries, sorting, adding,
    addFiles: (files) => void addFiles(files),
    setDayOn: (day, on) => setDayChoices((now) => new Map(now).set(day, on)),
    togglePhoto: ({ day, chosen }, photoId) => {
      const next = new Set(chosen)
      if (!next.delete(photoId) && next.size < MAX_CLIENT_ASSETS) next.add(photoId)
      setPhotoChoices((now) => new Map(now).set(day, next))
    },
    dateUndated: (day) => {
      setPhotos((now) => now.map((photo) => (photo.day === '' ? { ...photo, day } : photo)))
      // The day's own choice was made for other photos.
      setPhotoChoices((now) => new Map([...now].filter(([key]) => key !== '' && key !== day)))
    },
    addDays: () => void addDays(),
    stop: () => work.current?.abort(),
    cancel: () => {
      if (!work.current || !adding) return
      cancelled.current.add(work.current)
      work.current.abort()
    },
    clear: () => {
      drop(new Set(photos.map(({ id }) => id)))
      setDayChoices(new Map())
      setPhotoChoices(new Map())
    },
  }
}
