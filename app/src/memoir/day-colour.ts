/**
 * A memoir has no fixed brand colour: each day is coloured by its own photos.
 * deriveDayColour() turns a day's photo swatches into a small, accessible set:
 *   fill      solid block colour (date block, reader header)
 *   onFill    text on that block (white or near-black, whichever passes AA)
 *   ink       the day's colour as text/lines on white  (>= 4.5:1 on #ffffff)
 *   inkDark   the day's colour as text/lines on black  (>= 4.5:1 on #0e0e0e)
 *   swatches  the day's palette, for the colour strip
 */
export type DayColour = {
  fill: string
  onFill: string
  ink: string
  inkDark: string
  swatches: string[]
}

export const NEUTRAL_DAY: DayColour = {
  fill: '#3a3a38',
  onFill: '#ffffff',
  ink: '#3a3a38',
  inkDark: '#c9c9c4',
  swatches: [],
}

const WHITE: Rgb = [255, 255, 255]
const NEAR_BLACK: Rgb = [14, 14, 14]

type Rgb = [number, number, number]

function parseHex(hex: string): Rgb | null {
  const clean = hex.trim().replace('#', '')
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null
  return [0, 2, 4].map((i) => Number.parseInt(clean.slice(i, i + 2), 16)) as Rgb
}

function toHex([r, g, b]: Rgb): string {
  return `#${[r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('')}`
}

function channel(value: number): number {
  const c = value / 255
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
}

export function relativeLuminance(rgb: Rgb): number {
  return 0.2126 * channel(rgb[0]) + 0.7152 * channel(rgb[1]) + 0.0722 * channel(rgb[2])
}

export function contrastRatio(a: string, b: string): number {
  const ra = parseHex(a)
  const rb = parseHex(b)
  if (!ra || !rb) return 1
  const la = relativeLuminance(ra)
  const lb = relativeLuminance(rb)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

function mix(a: Rgb, b: Rgb, t: number): Rgb {
  return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]
}

function saturation([r, g, b]: Rgb): number {
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  return max === 0 ? 0 : (max - min) / max
}

/** Moves `base` toward `toward` in small steps until it reaches `target` contrast against `against`. */
function pushToContrast(base: Rgb, toward: Rgb, against: Rgb, target: number): Rgb {
  const againstHex = toHex(against)
  for (let t = 0; t <= 1; t += 0.04) {
    const candidate = mix(base, toward, t)
    if (contrastRatio(toHex(candidate), againstHex) >= target) return candidate
  }
  return toward
}

function pickLead(swatches: string[]): Rgb | null {
  const parsed = swatches.map(parseHex).filter((rgb): rgb is Rgb => rgb !== null)
  if (!parsed.length) return null
  const scored = parsed.map((rgb) => {
    const lum = relativeLuminance(rgb)
    // Prefer vivid mid-tones: they make the strongest blocks and still read as "the day".
    const midness = 1 - Math.min(1, Math.abs(lum - 0.18) / 0.5)
    return { rgb, score: saturation(rgb) * 0.7 + midness * 0.3 }
  })
  scored.sort((a, b) => b.score - a.score)
  return scored[0]?.rgb ?? null
}

export function deriveDayColour(swatches: string[], preferred?: string): DayColour {
  const preferredRgb = preferred ? parseHex(preferred) : null
  const lead = preferredRgb ?? pickLead(swatches)
  if (!lead) return { ...NEUTRAL_DAY, swatches: [...swatches] }

  // Block colour: deep enough that white text passes AA (most photo colours are), otherwise
  // keep it light and use near-black text instead.
  const whiteOk = contrastRatio(toHex(lead), '#ffffff') >= 4.5
  let fill = lead
  let onFill = '#ffffff'
  if (!whiteOk) {
    const darkOk = contrastRatio(toHex(lead), toHex(NEAR_BLACK)) >= 4.5
    if (darkOk && relativeLuminance(lead) > 0.4) {
      onFill = '#0e0e0e'
    } else {
      fill = pushToContrast(lead, NEAR_BLACK, WHITE, 4.5)
    }
  }

  const ink = pushToContrast(lead, NEAR_BLACK, WHITE, 4.5)
  const inkDark = pushToContrast(lead, WHITE, NEAR_BLACK, 4.5)

  return {
    fill: toHex(fill),
    onFill,
    ink: toHex(ink),
    inkDark: toHex(inkDark),
    swatches: [...swatches],
  }
}

/** CSS custom properties for an element coloured by its day. */
export function dayColourVars(colour: DayColour): Record<string, string> {
  return {
    '--day-fill': colour.fill,
    '--day-on-fill': colour.onFill,
    '--day-ink': colour.ink,
    '--day-ink-dark': colour.inkDark,
  }
}
