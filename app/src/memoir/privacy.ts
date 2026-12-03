export type PrivacyNoteInput = {
  /** `runtime` from the health check; empty while it is unknown. */
  runtime: string
  /** Capacitor / Electron platform as reported by the runtime adapter. */
  platform: string
  /** True inside the packaged desktop app. */
  packagedDesktop: boolean
  /** The configured API base: a relative path such as `/api`, or an absolute URL. */
  apiBase: string
  /** `window.location.hostname` of the page. */
  pageHostname: string
}

const NEUTRAL_NOTE = 'Your library stays in this browser.'
const DEVICE_NOTE = 'Everything, including the writing, happens on this device.'
const HOSTED_NOTE =
  "Photos are sent once to write the story and aren't stored. Memoir keeps a scrambled daily count for your browser and network. It is deleted after the day ends, and Cloudflare's recovery copies last up to 30 days."
const LOCAL_SERVER_NOTE = 'Stories are written by an AI server on this computer. Your library stays in this browser.'

function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase()
  return normalized === 'localhost'
    || normalized === '127.0.0.1'
    || normalized === '::1'
    || normalized === '[::1]'
}

function readAbsoluteHost(apiBase: string): { hostname: string; host: string } | null {
  if (!/^https?:\/\//i.test(apiBase.trim())) {
    return null
  }

  try {
    const url = new URL(apiBase.trim())
    return { hostname: url.hostname, host: url.host }
  } catch {
    return null
  }
}

function remoteNote(host: string): string {
  return `Your photos are sent to ${host} to write the story. ${NEUTRAL_NOTE}`
}

/**
 * One plain sentence about where photos go, based only on what is actually known.
 *
 * The API destination is resolved first: whatever a server says about its own
 * runtime, a remote API base always means the photos leave this device.
 */
export function describePrivacyNote(input: PrivacyNoteInput): string {
  // The native bridge never talks to the API base.
  if (input.platform === 'android' || input.platform === 'ios') {
    return DEVICE_NOTE
  }

  const absolute = readAbsoluteHost(input.apiBase)
  if (absolute && !isLocalHostname(absolute.hostname)) {
    return remoteNote(absolute.host)
  }

  if (input.packagedDesktop) {
    return DEVICE_NOTE
  }

  // The embedded model only counts as on-device when it is reached locally:
  // through a relative or local API base, from a page that is itself local.
  const pageIsLocal = input.pageHostname === '' || isLocalHostname(input.pageHostname)
  if (input.runtime === 'embedded-llama' && pageIsLocal) {
    return DEVICE_NOTE
  }

  if (input.runtime === 'cloudflare-workers-ai') {
    return HOSTED_NOTE
  }

  if (absolute) {
    return LOCAL_SERVER_NOTE
  }

  // A relative API base is served by the page's own host.
  if (isLocalHostname(input.pageHostname)) {
    return LOCAL_SERVER_NOTE
  }

  // A hosted page whose backend we have not identified yet could be the hosted
  // runtime, so stay neutral until the health check says what it is.
  if (!input.runtime || !input.pageHostname) {
    return NEUTRAL_NOTE
  }

  return remoteNote(input.pageHostname)
}
