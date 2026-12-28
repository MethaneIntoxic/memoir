import { MAX_CLIENT_ASSETS } from './assets.ts'
import { readPhotoMoment } from './photo-date.ts'

/**
 * Many photos at once, sorted into their days. A day's photos are chosen by when they were taken, not by looking at them:
 * shots seconds apart are one moment, and up to ten moments are spread over the day. Nothing leaves the device.
 */

export type CatchUpPhoto = {
  id: string
  file: File
  /** The day it was taken, or '' when the photo does not say. */
  day: string
  /** "HH:MM:SS" on the camera's clock, or ''. Used here only, never stored. */
  time: string
  url: string
}

export type CatchUpDay = { day: string; photos: CatchUpPhoto[] }

/** Photos taken this close together are one moment. */
const BURST_SECONDS = 20

/** The same file chosen twice is one photo. */
export function photoKey(file: Pick<File, 'name' | 'size' | 'lastModified'>): string {
  return `${file.name}|${file.size}|${file.lastModified}`
}

const byName = new Intl.Collator(undefined, { numeric: true })

/** The days, the latest first, each in the order it was taken. Photos with no date come last. */
export function groupByDay(photos: readonly CatchUpPhoto[]): CatchUpDay[] {
  const days = new Map<string, CatchUpPhoto[]>()
  for (const photo of photos) days.set(photo.day, [...days.get(photo.day) ?? [], photo])
  return [...days]
    .sort(([a], [b]) => (a === '' ? 1 : b === '' ? -1 : a < b ? 1 : -1))
    .map(([day, list]) => ({
      day,
      photos: list.sort((a, b) => (a.time === b.time || !a.time || !b.time ? byName.compare(a.file.name, b.file.name) : a.time < b.time ? -1 : 1)),
    }))
}

function secondsOf(time: string): number | null {
  if (!time) return null
  const [hours, minutes, seconds] = time.split(':').map(Number)
  return hours! * 3600 + minutes! * 60 + seconds!
}

/** Which of a day's photos go in: one of each moment, and no more than `limit`, spread evenly over the day. */
export function choosePhotos(photos: readonly CatchUpPhoto[], limit = MAX_CLIENT_ASSETS): Set<string> {
  const moments: CatchUpPhoto[][] = []
  let last: number | null = null
  for (const photo of photos) {
    const at = secondsOf(photo.time)
    if (at !== null && last !== null && at - last <= BURST_SECONDS) moments[moments.length - 1]!.push(photo)
    else moments.push([photo])
    last = at
  }
  const best = moments.map((moment) => moment[Math.floor(moment.length / 2)]!)
  const chosen = best.length <= limit ? best
    : Array.from({ length: limit }, (_, index) => best[Math.round((index * (best.length - 1)) / Math.max(1, limit - 1))]!)
  return new Set(chosen.map(({ id }) => id))
}

/** Reads the date of each file, a few at a time. Files that are not photos are left out. Stops early when `signal` is aborted. */
export async function sortPhotos(
  files: readonly File[],
  options: { makeId: () => string; makeUrl: (file: File) => string; onProgress?: (done: number, total: number) => void; signal?: AbortSignal },
): Promise<CatchUpPhoto[]> {
  const images = files.filter((file) => file.type.startsWith('image/'))
  const found = new Array<CatchUpPhoto>(images.length)
  let next = 0
  let done = 0
  async function worker() {
    while (next < images.length && !options.signal?.aborted) {
      const index = next
      next += 1
      const file = images[index]!
      const moment = await readPhotoMoment(file)
      found[index] = { id: options.makeId(), file, day: moment?.day ?? '', time: moment?.time ?? '', url: options.makeUrl(file) }
      done += 1
      if (done % 10 === 0 || done === images.length) options.onProgress?.(done, images.length)
    }
  }
  await Promise.all(Array.from({ length: 6 }, worker))
  return found.filter(Boolean)
}
