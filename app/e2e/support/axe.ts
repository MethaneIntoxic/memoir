import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { expect, type Page } from '@playwright/test'

/*
 * The accessibility check: axe-core run on the page as it is, against WCAG 2.0 and 2.1 level A and AA, 2.2 AA, and axe's own best-practice
 * rules (landmarks, headings, the page title and the like). A failure lists each rule, how serious axe thinks it is, and the elements.
 *
 * axe-core is injected into the page directly (no wrapper package), so there is one Playwright and nothing else to keep in step with it.
 * `expect.soft` is used, so one test that visits several screens reports every screen's problems, not only the first one's.
 */

const TAGS = ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa', 'best-practice']

const axeSource = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')

/**
 * Rules switched off, each with the reason. Keep this list short, and keep it in step with docs/20-browser-tests.md.
 * (Empty: nothing is switched off.)
 */
export const DELIBERATELY_OFF: ReadonlyArray<{ rule: string; why: string }> = []

export type ScanOptions = {
  /**
   * Look only inside this selector. Used for a dialog that is open over the page: the page behind it is switched off (`inert`), so the
   * rules about a whole page (one main landmark, one level-one heading) would only describe the part that is off.
   */
  within?: string
}

type Violation = { id: string; impact?: string | null; help: string; nodes: Array<{ target: unknown[]; failureSummary?: string }> }
type Incomplete = { id: string; nodes: Array<{ target: unknown[] }> }

/** Waits until the page is still: no CSS animation or transition is running, since a half-faded colour fails a contrast check. */
async function settle(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()))
    const running = () => document.getAnimations().filter((animation) => animation.playState === 'running')
    for (let tries = 0; tries < 50 && running().length > 0; tries += 1) {
      await Promise.allSettled(running().map((animation) => animation.finished))
    }
  })
}

/** Runs axe on the page as it is now. `label` names the screen in a failure. */
export async function expectNoViolations(page: Page, label: string, options: ScanOptions = {}): Promise<void> {
  await settle(page)
  const off = DELIBERATELY_OFF.map(({ rule }) => rule)
  const { violations, incomplete } = await page.evaluate(
    async ({ source, tags, disabled, within }) => {
      const scope = window as unknown as { axe?: { run: (context: unknown, options: unknown) => Promise<{ violations: Violation[]; incomplete: Incomplete[] }> } }
      if (!scope.axe) new Function(source)()
      const rules = Object.fromEntries(disabled.map((rule) => [rule, { enabled: false }]))
      const result = await scope.axe!.run(within ? { include: [within] } : document, { runOnly: { type: 'tag', values: tags }, rules })
      return {
        violations: result.violations.map(({ id, impact, help, nodes }) => ({
          id,
          impact,
          help,
          nodes: nodes.map(({ target, failureSummary }) => ({ target: target as unknown[], failureSummary })),
        })),
        incomplete: result.incomplete.map(({ id, nodes }) => ({ id, targets: nodes.map((node) => node.target.join(' ')) })),
      }
    },
    { source: axeSource, tags: TAGS, disabled: off, within: options.within ?? null },
  )
  // What axe could not decide (a colour over a photo, say) is not a failure; MEMOIR_AXE_INCOMPLETE=1 lists it, to be looked at by eye.
  if (process.env.MEMOIR_AXE_INCOMPLETE && incomplete.length > 0) {
    console.log(`axe could not decide on ${label}: ${incomplete.map((entry) => `${entry.id} [${entry.targets.join(' | ')}]`).join(', ')}`)
  }
  const lines = violations.map((violation) => {
    const where = violation.nodes.slice(0, 4).map((node) => {
      const reason = (node.failureSummary ?? '').split('\n')[1]?.trim()
      return `${node.target.join(' ')}${reason ? ` [${reason}]` : ''}`
    })
    const more = violation.nodes.length > 4 ? ` (+${violation.nodes.length - 4} more)` : ''
    return `${violation.id} (${violation.impact}): ${violation.help}\n      ${where.join('\n      ')}${more}`
  })
  expect.soft(lines, `${label}: accessibility problems found by axe`).toEqual([])
}
