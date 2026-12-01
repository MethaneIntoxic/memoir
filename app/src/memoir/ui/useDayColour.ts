import { useEffect, useState } from 'react'
import { deriveDayColour, NEUTRAL_DAY, type DayColour } from '../day-colour.ts'
import { extractDayPalette } from '../palette.ts'
import type { Asset, Memoir } from '../types.ts'

const swatchCache = new Map<string, string[]>()

function cacheKey(assets: Array<Pick<Asset, 'id'>>): string {
  return assets.map((asset) => asset.id).join('|')
}

async function swatchesFor(assets: Array<Pick<Asset, 'id' | 'dataUrl'>>): Promise<string[]> {
  const key = cacheKey(assets)
  const cached = swatchCache.get(key)
  if (cached) return cached
  const { day } = await extractDayPalette(assets)
  swatchCache.set(key, day.swatches)
  return day.swatches
}

/** The colour of one day, from its photos (and an optional chosen swatch). */
export function useDayColour(assets: Array<Pick<Asset, 'id' | 'dataUrl'>>, preferred?: string): DayColour {
  const key = cacheKey(assets)
  const [loaded, setLoaded] = useState<{ key: string; swatches: string[] } | null>(null)

  useEffect(() => {
    if (!assets.length) return
    let cancelled = false
    void swatchesFor(assets).then((swatches) => {
      if (!cancelled) setLoaded({ key: cacheKey(assets), swatches })
    })
    return () => {
      cancelled = true
    }
  }, [assets])

  if (!assets.length) return NEUTRAL_DAY
  const swatches = loaded?.key === key ? loaded.swatches : swatchCache.get(key)
  return swatches ? deriveDayColour(swatches, preferred) : NEUTRAL_DAY
}

/** Day colours for a list of memoirs, keyed by memoir id. Missing entries are still being worked out. */
export function useDayColours(memoirs: Memoir[]): Map<string, DayColour> {
  const [colours, setColours] = useState<Map<string, DayColour>>(() => new Map())

  useEffect(() => {
    let cancelled = false
    void Promise.all(
      memoirs.map(async (memoir) => [memoir.id, deriveDayColour(await swatchesFor(memoir.assets), memoir.accentColor)] as const),
    ).then((entries) => {
      if (!cancelled) setColours(new Map(entries))
    })
    return () => {
      cancelled = true
    }
  }, [memoirs])

  return colours
}
