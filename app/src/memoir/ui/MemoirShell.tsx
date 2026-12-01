import type { ReactNode } from 'react'
import { ArchiveIcon, GearIcon, PlusIcon } from './icons.tsx'
import { StatusLine } from './StatusLine.tsx'

export type MemoirView = 'archive' | 'compose' | 'reader' | 'editor' | 'settings'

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
  const inLibrary = view === 'archive' || view === 'reader' || view === 'editor'

  return (
    <div
      className={`app view-${view}`}
      inert={isModalOpen ? true : undefined}
      aria-hidden={isModalOpen ? true : undefined}
    >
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
              <ArchiveIcon aria-hidden="true" />
              <span className="nav-text">Library</span>
            </button>
            <button
              type="button"
              className="nav-link"
              onClick={onSettings}
              aria-current={view === 'settings' ? 'page' : undefined}
              aria-label="Settings"
            >
              <GearIcon aria-hidden="true" />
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

      <main className="app-main" id="main">
        {children}
      </main>
    </div>
  )
}
