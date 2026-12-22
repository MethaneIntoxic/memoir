import { test } from '@playwright/test'
// Temporary: which recorder settings finish in Firefox. Removed in the next commit.
for (const fixed of [false, true]) test(`probe ${fixed}`, async ({ page, browser }) => {
  test.setTimeout(170_000)
  if (fixed) await page.clock.setFixedTime(new Date('2026-05-14T12:00:00Z'))
  await page.goto('/')
  const out = await page.evaluate(async () => {
    const lines: string[] = [navigator.userAgent, `perf ${performance.now()}`]
    const mimes = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1', 'video/mp4', 'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp9', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp8', 'video/webm']
    lines.push(mimes.map((mime) => `${mime}=${MediaRecorder.isTypeSupported(mime)}`).join(' '))
    const run = async (mime: string, attached: boolean, slice: number, bits: number) => {
      const canvas = document.createElement('canvas'); canvas.width = 720; canvas.height = 900
      if (attached) document.body.append(canvas)
      const ctx = canvas.getContext('2d')!
      ctx.fillRect(0, 0, 9, 9)
      const stream = canvas.captureStream(24)
      const log: string[] = []
      let recorder: MediaRecorder
      try { recorder = new MediaRecorder(new MediaStream(stream.getVideoTracks()), { ...(mime ? { mimeType: mime } : {}), ...(bits ? { videoBitsPerSecond: bits } : {}) }) } catch (error) { return `threw ${String(error)}` }
      const t0 = performance.now()
      const at = () => Math.round(performance.now() - t0)
      recorder.onstart = () => log.push(`start@${at()}`)
      recorder.ondataavailable = (event) => log.push(`data ${event.data.size}@${at()}`)
      recorder.onerror = (event) => log.push(`error ${String((event as unknown as { error: unknown }).error)}@${at()}`)
      const stopped = new Promise<void>((resolve) => { recorder.onstop = () => { log.push(`stop@${at()}`); resolve() } })
      try { if (slice) recorder.start(slice); else recorder.start() } catch (error) { return `start threw ${String(error)}` }
      for (let frame = 0; frame < 48; frame += 1) {
        ctx.fillStyle = `hsl(${frame * 7} 80% 50%)`; ctx.fillRect(0, 0, 720, 900)
        await new Promise((resolve) => setTimeout(resolve, 41))
      }
      log.push(`calling stop@${at()} state=${recorder.state} type=${recorder.mimeType}`)
      if (recorder.state !== 'inactive') recorder.stop()
      await Promise.race([stopped, new Promise((resolve) => setTimeout(resolve, 8000))])
      stream.getTracks().forEach((track) => track.stop()); canvas.remove()
      return log.join(', ')
    }
    for (const mime of [...mimes.filter((mime) => MediaRecorder.isTypeSupported(mime)), '']) lines.push(`[${mime}] detached: ${await run(mime, false, 0, 3_600_000)}`)
    lines.push(`default attached: ${await run('', true, 0, 3_600_000)}`)
    lines.push(`vp8 sliced: ${await run('video/webm;codecs=vp8', false, 500, 0)}`)
    return lines
  }).catch((error: unknown) => [String(error)])
  for (const line of out) console.log(`PROBE ${browser.version()} fixed=${fixed} ${line}`)
})
