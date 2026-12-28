// Turns on offline use for the website only. The desktop app and the phone apps ship their files already.

export function shouldRegister(input: { built: boolean; platform: string; protocol: string; hostname: string; supported: boolean }): boolean {
  if (!input.built || !input.supported || input.platform !== 'web') return false
  return input.protocol === 'https:' || input.hostname === 'localhost' || input.hostname === '127.0.0.1'
}

export function registerServiceWorker(platform: string, built: boolean): void {
  const supported = 'serviceWorker' in navigator
  if (!shouldRegister({ built, platform, protocol: window.location.protocol, hostname: window.location.hostname, supported })) return
  const register = () => {
    // A browser that refuses (private mode, storage switched off) keeps the site as it was.
    try {
      void navigator.serviceWorker.register('./sw.js', { scope: './' }).catch(() => undefined)
    } catch {
      // Same: offline use is extra, never a reason to show an error.
    }
  }
  if (document.readyState === 'complete') register()
  else window.addEventListener('load', register, { once: true })
}
