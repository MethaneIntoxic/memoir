import { useEffect, useMemo, useState } from 'react'
import { deriveDayColour, type DayColour } from '../day-colour.ts'
import { extractDayPalette } from '../palette.ts'
import type { Asset, Memoir } from '../types.ts'

type SwatchAsset = Pick<Asset, 'id' | 'dataUrl'>

const MAX_CACHE_ENTRIES = 120
const swatchCache = new Map<string, string[]>()

/** Order-independent (re-ordering photos keeps the colours) and changes when a photo's data does. */
export function swatchCacheKey(assets: SwatchAsset[]): string {
  return assets.map((asset) => `${asset.id}:${asset.dataUrl.length}`).sort().join('|')
}

function cacheSwatches(key: string, swatches: string[]) {
  if (swatchCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = swatchCache.keys().next().value
    if (oldestKey !== undefined) swatchCache.delete(oldestKey)
  }
  swatchCache.set(key, swatches)
}

async function swatchesFor(assets: SwatchAsset[]): Promise<string[]> {
  if (!assets.length) return []
  const key = swatchCacheKey(assets)
  const cached = swatchCache.get(key)
  if (cached) return cached
  const { day } = await extractDayPalette(assets)
  cacheSwatches(key, day.swatches)
  return day.swatches
}

/** The colour of one day, from its photos (and an optional chosen swatch). */
export function useDayColour(assets: SwatchAsset[], preferred?: string): DayColour {
  const key = swatchCacheKey(assets)
  const [loaded, setLoaded] = useState<{ key: string; swatches: string[] } | null>(null)

  useEffect(() => {
    if (!assets.length || swatchCache.has(key)) return
    let cancelled = false
    void swatchesFor(assets).then((swatches) => {
      if (!cancelled) setLoaded({ key, swatches })
    })
    return () => {
      cancelled = true
    }
  }, [assets, key])

  const swatches = assets.length
    ? swatchCache.get(key) ?? (loaded?.key === key ? loaded.swatches : undefined)
    : undefined
  return useMemo(() => deriveDayColour(swatches ?? [], preferred), [swatches, preferred])
}

/** Day colours for a list of memoirs, keyed by memoir id. Missing entries are still being worked out. */
export function useDayColours(memoirs: Memoir[]): Map<string, DayColour> {
  const [resolved, setResolved] = useState<Map<string, string[]>>(() => new Map())

  useEffect(() => {
    const pending = memoirs.filter((memoir) => memoir.assets.length && !swatchCache.has(swatchCacheKey(memoir.assets)))
    if (!pending.length) return
    let cancelled = false
    void Promise.all(pending.map(async (memoir) => [memoir.id, await swatchesFor(memoir.assets)] as const)).then((entries) => {
      if (!cancelled) setResolved(new Map(entries))
    })
    return () => {
      cancelled = true
    }
  }, [memoirs])

  return useMemo(() => {
    const colours = new Map<string, DayColour>()
    for (const memoir of memoirs) {
      const swatches = memoir.assets.length
        ? swatchCache.get(swatchCacheKey(memoir.assets)) ?? resolved.get(memoir.id)
        : []
      if (swatches) colours.set(memoir.id, deriveDayColour(swatches, memoir.accentColor))
    }
    return colours
  }, [memoirs, resolved])
}
