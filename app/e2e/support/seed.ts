import type { Page } from '@playwright/test'
import { makePng } from './png.ts'

export type SeedMemoir = { id: string; title: string; day: string; people?: string[]; chapters?: string[] }

/**
 * Puts memoirs in the library before the app opens, for tests that need many. They go in through the localStorage copy an older build
 * leaves when its database fails, which the app takes in on launch, so nothing here knows the database.
 */
export async function seedLibrary(page: Page, memoirs: SeedMemoir[]): Promise<void> {
  const photo = `data:image/png;base64,${makePng([40, 90, 140]).toString('base64')}`
  const at = '2026-05-01T09:00:00.000Z'
  const record = {
    version: 2,
    updatedAt: at,
    memoirs: memoirs.map(({ id, title, day, people, chapters = ['One', 'Two', 'Three'] }) => ({
      id, title, createdAt: at, updatedAt: at, dayDate: day, summary: 'A quiet day.', quote: 'So it was.', tone: 'romantic', theme: 'soft-archive',
      notes: '', musicCue: '', ...(people ? { people } : {}),
      assets: chapters.map((_, index) => ({ id: `${id}-a${index}`, name: `photo-${index}.png`, dataUrl: photo, width: 96, height: 64, mimeType: 'image/png' })),
      sections: chapters.map((caption, index) => ({ id: `${id}-s${index}`, assetId: `${id}-a${index}`, caption, body: `Text of ${caption}.` })),
      diagnostics: { backend: 'e2e', model: 'e2e', reason: 'Seeded by the browser test.' },
    })),
  }
  await page.addInitScript((text) => {
    // Once: a reload must find what the app stored, not the seed again.
    if (sessionStorage.getItem('e2e-seeded')) return
    sessionStorage.setItem('e2e-seeded', '1')
    localStorage.setItem('memoir.archive.v2', text)
  }, JSON.stringify(record))
}
