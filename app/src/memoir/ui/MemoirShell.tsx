import { useRef, type ReactNode } from 'react'
import { GearIcon, PlusIcon } from './icons.tsx'
import { StatusLine } from './StatusLine.tsx'

export type MemoirView = 'archive' | 'compose' | 'reader' | 'editor' | 'settings' | 'lookback' | 'collection' | 'catchup'

type MemoirShellProps = {
  view: MemoirView
  stage: string
  isModalOpen: boolean
  onLibrary: () => void
  onCreate: () => void
  onSettings: () => void
  children: ReactNode
}

export function MemoirShell({
  view,
  stage,
  isModalOpen,
  onLibrary,
  onCreate,
  onSettings,
  children,
}: MemoirShellProps) {
  const mainRef = useRef<HTMLElement>(null)
  const inLibrary = view !== 'compose' && view !== 'settings'

  return (
    <div
      className={`app view-${view}`}
      inert={isModalOpen ? true : undefined}
      aria-hidden={isModalOpen ? true : undefined}
    >
      {/* The address after # belongs to the app's screens, so the link moves the focus itself and leaves the address alone. */}
      <a
        className="skip-link"
        href="#main"
        onClick={(event) => {
          event.preventDefault()
          mainRef.current?.focus()
        }}
      >
        Skip to content
      </a>
      <header className="app-header">
        <div className="app-header-inner">
          <button type="button" className="wordmark" onClick={onLibrary} aria-label="Memoir — go to your library">
            Memoir
          </button>

          <nav className="app-nav" aria-label="Primary">
            <button
              type="button"
              className="nav-link is-desktop-only"
              onClick={onLibrary}
              aria-current={inLibrary ? 'page' : undefined}
            >
              <span className="nav-text">Library</span>
            </button>
            <button
              type="button"
              className="nav-link"
              onClick={onSettings}
              aria-current={view === 'settings' ? 'page' : undefined}
              aria-label="Settings"
            >
              <GearIcon className="nav-icon" aria-hidden="true" />
              <span className="nav-text">Settings</span>
            </button>
            {view !== 'compose' ? (
              <button type="button" className="btn btn-primary btn-sm" onClick={onCreate}>
                <PlusIcon aria-hidden="true" />
                <span>New<span className="nav-text"> memoir</span></span>
              </button>
            ) : null}
          </nav>
        </div>
      </header>

      <StatusLine stage={stage} />

      <main className="app-main" id="main" ref={mainRef} tabIndex={-1}>
        {children}
      </main>
    </div>
  )
}
