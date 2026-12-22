import { expect, openApp, test } from './support/app.ts'
// Temporary: why Firefox's audio clock stands still. Removed in the next commit.
for (const clicked of [false, true]) test(`probe ${clicked}`, async ({ page, browserName }) => {
  test.setTimeout(100_000)
  await openApp(page)
  await page.evaluate(() => { document.body.insertAdjacentHTML('afterbegin', '<button id="p" style="position:fixed;z-index:99999;top:0;left:0">probe</button>')
    document.getElementById('p')!.onclick = () => { (window as never as Record<string, unknown>).__c = '1' } })
  if (clicked) await page.click('#p')
  const lines = await page.evaluate(async () => {
    const lines: string[] = []
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))
    lines.push(`activation ${JSON.stringify([navigator.userActivation?.hasBeenActive, navigator.userActivation?.isActive])} policy ${String((navigator as never as { getAutoplayPolicy?: (kind: string) => string }).getAutoplayPolicy?.('audiocontext'))} clicked ${String((window as never as Record<string, unknown>).__c)}`)
    lines.push(`devices ${JSON.stringify((await navigator.mediaDevices?.enumerateDevices().catch(() => []))?.map((device) => device.kind))}`)
    for (const mode of ['bare', 'source to stream', 'source to speakers', 'source to both']) {
      const ctx = new AudioContext()
      const log: string[] = [ctx.state]
      ctx.onstatechange = () => log.push(`->${ctx.state}`)
      if (mode !== 'bare') {
        const osc = ctx.createOscillator()
        if (mode !== 'source to speakers') osc.connect(ctx.createMediaStreamDestination())
        if (mode !== 'source to stream') osc.connect(ctx.destination)
        osc.start()
      }
      void ctx.resume().then(() => log.push('resumed'), (error: unknown) => log.push(String(error)))
      for (const ms of [50, 200, 500, 1000, 2000, 4000]) { await sleep(ms); log.push(`${ctx.currentTime.toFixed(3)}`) }
      lines.push(`${mode}: ${log.join(' ')}`)
      void ctx.close()
    }
    return lines
  })
  for (const line of lines) console.log(`PROBE ${browserName} clicked=${clicked} ${line}`)
  expect(lines.length).toBe(6)
})
