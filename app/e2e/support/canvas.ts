import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { Page } from '@playwright/test'

/*
 * The poster, the carousel images and the video are drawn on a canvas, so their words are not in the page for a test to read. Instead the
 * page is told (before it loads) to write down every `fillText` call: the text, the size of the canvas it went on, and which way and from
 * where it was set. A test then asks what was drawn on a canvas of a given size: 1080 x 1350 is a poster or a carousel image, 720 x 900
 * the video. This reads exactly what the real drawing code asked the real browser to draw.
 */

export type Drawn = { text: string; width: number; height: number; align: string; direction: string }

export const POSTER_SIZE = { width: 1080, height: 1350 } as const
export const VIDEO_SIZE = { width: 720, height: 900 } as const

/** Call before the page loads (before `openApp`). */
export async function recordCanvasText(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const drawn: Array<{ text: string; width: number; height: number; align: string; direction: string }> = []
    ;(window as unknown as { __drawn: typeof drawn }).__drawn = drawn
    const original = CanvasRenderingContext2D.prototype.fillText
    CanvasRenderingContext2D.prototype.fillText = function (this: CanvasRenderingContext2D, ...args: [string, number, number, number?]) {
      drawn.push({ text: String(args[0]), width: this.canvas.width, height: this.canvas.height, align: this.textAlign, direction: this.direction })
      return original.apply(this, args)
    }
  })
}

/** Forgets what was drawn so far, so the next output is read on its own. */
export async function forgetDrawn(page: Page): Promise<void> {
  await page.evaluate(() => {
    ;(window as unknown as { __drawn: unknown[] }).__drawn.length = 0
  })
}

/** Everything drawn on canvases of this size since the last `forgetDrawn`, in order. */
export async function drawnOn(page: Page, size: { width: number; height: number }): Promise<Drawn[]> {
  const all = await page.evaluate(() => (window as unknown as { __drawn: Drawn[] }).__drawn.slice())
  return all.filter((entry) => entry.width === size.width && entry.height === size.height)
}

/** The distinct texts drawn on canvases of this size. */
export async function drawnTexts(page: Page, size: { width: number; height: number }): Promise<string[]> {
  return [...new Set((await drawnOn(page, size)).map((entry) => entry.text))]
}

/**
 * For a person to look at: when MEMOIR_E2E_SHOTS names a folder, writes the image shown by `selector` (a poster or a carousel image
 * preview) there. Does nothing otherwise. Never writes inside the repository unless that is what the folder is.
 */
export async function saveShot(page: Page, selector: string, name: string): Promise<string | null> {
  const folder = process.env.MEMOIR_E2E_SHOTS
  if (!folder) return null
  const base64 = await page.locator(selector).evaluate(async (image) => {
    const response = await fetch((image as HTMLImageElement).src)
    const bytes = new Uint8Array(await response.arrayBuffer())
    let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    return btoa(binary)
  })
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, name)
  writeFileSync(file, Buffer.from(base64, 'base64'))
  return file
}

/** For a person to look at: when MEMOIR_E2E_SHOTS names a folder, a picture of this element as it looks now. Does nothing otherwise. */
export async function saveElementShot(page: Page, selector: string, name: string): Promise<string | null> {
  const folder = process.env.MEMOIR_E2E_SHOTS
  if (!folder) return null
  mkdirSync(folder, { recursive: true })
  const file = path.join(folder, name)
  await page.locator(selector).first().screenshot({ path: file })
  return file
}

/** For a person to look at: the last frame of the finished video (the closing card), when MEMOIR_E2E_SHOTS names a folder. */
export async function saveVideoEnd(page: Page, name: string): Promise<string | null> {
  if (!process.env.MEMOIR_E2E_SHOTS) return null
  await page.locator('.proof-single-preview video').evaluate(async (video: HTMLVideoElement) => {
    video.pause()
    // A recorded video does not know its length until it has been read to the end; asking for a time far past it gets there.
    await new Promise<void>((resolve) => {
      video.addEventListener('seeked', () => resolve(), { once: true })
      video.currentTime = 1e9
    })
    await new Promise<void>((resolve) => {
      if (video.readyState >= 2) resolve()
      else video.addEventListener('loadeddata', () => resolve(), { once: true })
    })
    video.currentTime = Math.max(0, video.duration - 0.3)
    await new Promise<void>((resolve) => video.addEventListener('seeked', () => resolve(), { once: true }))
  })
  return saveElementShot(page, '.proof-single-preview video', name)
}
