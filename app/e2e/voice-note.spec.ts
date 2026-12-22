import { readFileSync } from 'node:fs'
import type { Page } from '@playwright/test'
import { expectNoViolations } from './support/axe.ts'
import { expect, openApp, openButtonFor, test, writeMemoir, MOCK_STORY } from './support/app.ts'

/*
 * Voice notes. Chromium and Firefox record from a made-up microphone (playwright.config.ts). WebKit on Linux has no
 * MediaRecorder, so there only the sentence a person gets is checked.
 */

const field = (page: Page) => page.getByRole('group', { name: 'Voice note' })
const player = (page: Page) => page.locator('audio[aria-label="Voice note"]')

async function openEditor(page: Page): Promise<void> {
  await openApp(page)
  await writeMemoir(page, { ownWords: 'The smell of the market.' })
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(field(page)).toBeVisible()
}

/** Records for a moment and waits for the player. */
async function record(page: Page, button = 'Record'): Promise<void> {
  await field(page).getByRole('button', { name: button, exact: true }).click()
  const stop = field(page).getByRole('button', { name: 'Stop', exact: true })
  await expect(stop).toBeFocused()
  await expect(field(page).getByRole('status')).toHaveText('Recording')
  // The elapsed time runs: a second of sound is there to keep.
  await expect(field(page).getByText('0:01')).toBeVisible()
  await stop.click()
  await expect(player(page)).toBeVisible()
  await expect(field(page).getByRole('status')).toHaveText('Voice note recorded')
}

/** The player has read the recording: it knows what it is holding. */
async function loads(page: Page): Promise<void> {
  await expect.poll(() => player(page).evaluate((audio: HTMLAudioElement) => audio.readyState)).toBeGreaterThanOrEqual(1)
  expect(await player(page).evaluate((audio: HTMLAudioElement) => audio.error)).toBeNull()
}

test.describe('with a microphone', () => {
  test.skip(({ browserName }) => browserName === 'webkit', 'WebKit on Linux has no MediaRecorder')

  test('record, stop, play, save, reload: the voice note is still there', async ({ page }) => {
    await openEditor(page)
    await record(page)
    await expect(field(page).getByRole('button', { name: 'Record again' })).toBeFocused()
    await loads(page)
    const src = await player(page).getAttribute('src')
    expect(src).toMatch(/^data:audio\/(mp4|webm|ogg);base64,/)
    await expectNoViolations(page, 'Editor with a voice note')

    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('All changes saved')).toBeVisible()
    await page.goto('/')
    await openButtonFor(page, MOCK_STORY.title).click()
    await expect(page.getByRole('heading', { level: 2, name: 'Voice note' })).toBeVisible()
    await loads(page)
    expect(await player(page).getAttribute('src')).toBe(src)
    await expect(player(page)).toHaveJSProperty('paused', true)
    await expectNoViolations(page, 'Reader with a voice note')
  })

  test('removing and recording again are edits that Undo takes back', async ({ page }) => {
    await openEditor(page)
    await record(page)
    const first = await player(page).getAttribute('src')

    await field(page).getByRole('button', { name: 'Remove' }).click()
    await expect(player(page)).toHaveCount(0)
    await expect(field(page).getByRole('button', { name: 'Record', exact: true })).toBeFocused()
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(player(page)).toHaveAttribute('src', first ?? '')

    await record(page, 'Record again')
    await expect(player(page)).not.toHaveAttribute('src', first ?? '')
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(player(page)).toHaveAttribute('src', first ?? '')
  })

  test('leaving the editor while recording keeps what was recorded and turns the microphone off', async ({ page }) => {
    await page.addInitScript(() => {
      const tracks: MediaStreamTrack[] = []
      Object.assign(window, { microphoneTracks: tracks })
      const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices)
      navigator.mediaDevices.getUserMedia = async (constraints) => {
        const stream = await real(constraints)
        tracks.push(...stream.getTracks())
        return stream
      }
    })
    await openEditor(page)
    await field(page).getByRole('button', { name: 'Record', exact: true }).click()
    await expect(field(page).getByText('0:01')).toBeVisible()
    await page.getByRole('button', { name: 'Done' }).click()
    await expect(page.getByRole('heading', { level: 2, name: 'Voice note' })).toBeVisible()
    const states = await page.evaluate(() => (window as unknown as { microphoneTracks: MediaStreamTrack[] }).microphoneTracks.map((track) => track.readyState))
    expect(states).toEqual(['ended'])
    await expect(page.getByRole('button', { name: 'Save', exact: true })).toBeVisible()
  })

  test('the shared web page has no voice', async ({ page }) => {
    await openEditor(page)
    await record(page)
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByText('All changes saved')).toBeVisible()
    await page.getByRole('button', { name: 'Done' }).click()
    await page.getByRole('button', { name: 'Share', exact: true }).click()
    const downloading = page.waitForEvent('download')
    await page.getByRole('dialog').getByRole('button', { name: /Web page/ }).click()
    const html = readFileSync(await (await downloading).path(), 'utf8')
    expect(html).toContain('The smell of the market.')
    expect(html).not.toMatch(/data:audio|<audio|Voice note/i)
  })
})

test('a refused microphone gets one plain sentence', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: { getUserMedia: () => Promise.reject(new DOMException('refused', 'NotAllowedError')) },
    })
    if (!('MediaRecorder' in window)) Object.assign(window, { MediaRecorder: class {} })
  })
  await openEditor(page)
  await field(page).getByRole('button', { name: 'Record', exact: true }).click()
  await expect(field(page).locator('.field-error')).toHaveText("Memoir isn't allowed to use the microphone.")
  await expect(field(page).getByRole('button', { name: 'Record', exact: true })).toBeFocused()
  await expect(player(page)).toHaveCount(0)
  await expectNoViolations(page, 'Editor after a refused microphone')
})

test('a browser that cannot record says so', async ({ page, browserName }) => {
  if (browserName !== 'webkit') {
    await page.addInitScript(() => Object.defineProperty(window, 'MediaRecorder', { configurable: true, value: undefined }))
  }
  await openEditor(page)
  await field(page).getByRole('button', { name: 'Record', exact: true }).click()
  await expect(field(page).locator('.field-error')).toHaveText("This browser can't record sound.")
})
