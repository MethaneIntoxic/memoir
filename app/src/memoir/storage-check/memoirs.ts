// Memoirs for the library check: whole records the app would accept, with photos of a real size. Kept apart from library-check.ts so a
// test can build them without a browser (it passes its own photos).

import type { Memoir } from '../types.ts'

const FILLER = 'the light was low and the train ran slow past fields we did not name '

/** `count` memoirs of `photos` photos each, taking each photo's data URL from `pool`. */
export function buildMemoirRows(count: number, photos: number, pool: readonly string[]): Memoir[] {
  const memoirs: Memoir[] = []
  for (let i = 0; i < count; i += 1) {
    const day = new Date(Date.UTC(2024, 0, 1 + (i % 700), 12))
    const id = `check-${i}`
    const assets = Array.from({ length: photos }, (_, k) => ({
      id: `${id}-a${k}`,
      name: `IMG_${k}.jpg`,
      width: 960,
      height: 720,
      // Shared with the pool on purpose: the seed holds almost no memory of its own, and the copy that matters is the one read back from the database.
      dataUrl: pool[(i * 7 + k) % pool.length],
    }))
    memoirs.push({
      id,
      createdAt: day.toISOString(),
      updatedAt: new Date(day.getTime() + 1000).toISOString(),
      title: `A day number ${i}`,
      summary: FILLER.repeat(4).trim(),
      quote: FILLER.repeat(2).trim(),
      tone: 'romantic',
      theme: 'noir-journal',
      notes: FILLER.repeat(3).trim(),
      musicCue: 'Station piano',
      assets,
      sections: assets.map((asset, k) => ({ id: `${id}-s${k}`, assetId: asset.id, caption: `Caption ${k} on the way`, body: 'The light was low. '.repeat(30) })),
      diagnostics: { backend: 'ollama', model: 'gemma4:e2b', reason: 'live-model', stage: 'finalize', generatedAt: day.toISOString(), available: true, modelInstalled: true, assetCount: photos },
    })
  }
  return memoirs
}
