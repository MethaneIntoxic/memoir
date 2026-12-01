import { memo, useMemo, useState, type ChangeEvent } from 'react'
import type { Memoir } from '../types.ts'
import { createSampleFilmRollMemoir } from '../sample-roll.ts'
import { ImageIcon, PlayIcon, SearchIcon, ShieldCheckIcon, TrashIcon, UploadIcon } from './icons.tsx'

type ArchiveScreenProps = {
  archiveReady: boolean
  isEdgeAi?: boolean
  memoirs: Memoir[]
  onCreate: () => void
  onOpen: (memoir: Memoir) => void
  onPlayCinema: (memoir: Memoir) => void
  onOpenSampleRoll: () => void
  onDeleteMemoir: (memoirId: string) => void
  onImport: (event: ChangeEvent<HTMLInputElement>) => void
}

function formatDate(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return 'Saved memoir'
  return date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })
}

function countLabel(count: number) {
  return `${count} ${count === 1 ? 'photo' : 'photos'}`
}

function ImportButton({ onImport, compact = false }: { onImport: ArchiveScreenProps['onImport']; compact?: boolean }) {
  return (
    <label className={`btn btn-secondary file-btn${compact ? ' btn-sm' : ''}`}>
      {compact ? <UploadIcon aria-hidden="true" /> : null}
      <span>{compact ? 'Import' : 'Import a .memoir file'}</span>
      <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
    </label>
  )
}

function EmptyArchive({
  archiveReady,
  isEdgeAi,
  onCreate,
  onOpenSampleRoll,
  onImport,
}: Pick<ArchiveScreenProps, 'archiveReady' | 'onCreate' | 'onOpenSampleRoll' | 'onImport'> & { isEdgeAi: boolean }) {
  const [sample] = useState(createSampleFilmRollMemoir)
  const leadAsset = sample.assets[0]
  const secondaryAssets = sample.assets.slice(1, 3)
  const leadSection = sample.sections[0]

  return (
    <div className="library-empty">
      <div className="library-intro">
        <div className="library-copy">
          <h1>A day of photos, written down.</h1>
          <p className="library-lead" aria-live="polite">
            {archiveReady
              ? 'Pick 3 to 10 photos from one day. Memoir writes a short story to go with them, in the voice you choose. Change anything, then keep it or share it.'
              : 'Opening your library…'}
          </p>
          <div className="library-actions">
            <button type="button" className="btn btn-primary" onClick={onCreate}>Choose photos</button>
            <button type="button" className="btn btn-secondary" onClick={onOpenSampleRoll}>See an example</button>
            <label className="btn btn-quiet file-btn">
              <span>Import a .memoir file</span>
              <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
            </label>
          </div>
          <div className="library-how">
            <h2>How it works</h2>
            <ol>
              <li><span className="library-step-number">1</span><span><strong>Choose photos</strong><span>Pick 3 to 10 photos from one day.</span></span></li>
              <li><span className="library-step-number">2</span><span><strong>Pick a voice</strong><span>Choose the tone that sounds right to you.</span></span></li>
              <li><span className="library-step-number">3</span><span><strong>Read, fix, share</strong><span>Change anything, then keep or share your story.</span></span></li>
            </ol>
          </div>
          <p className="library-privacy">
            <ShieldCheckIcon aria-hidden="true" />
            <span>{isEdgeAi
              ? "Photos are sent once to write the story and aren't stored. Your library stays in this browser."
              : 'Everything, including the writing, happens on this device.'}</span>
          </p>
        </div>

        <button type="button" className="memoir-page theme-soft-archive library-preview" onClick={onOpenSampleRoll} aria-label="Open the example memoir">
          {leadAsset ? <img className="photo library-preview-lead" src={leadAsset.dataUrl} alt="" /> : null}
          <span className="library-preview-title">{sample.title}</span>
          {leadSection ? <span className="library-preview-caption">{leadSection.caption}</span> : null}
          <span className="library-preview-secondary" aria-hidden="true">
            {secondaryAssets.map((asset) => <img className="photo" key={asset.id} src={asset.dataUrl} alt="" />)}
          </span>
        </button>
      </div>
    </div>
  )
}

const ArchiveCard = memo(function ArchiveCard({
  memoir,
  onOpen,
  onPlayCinema,
  onDeleteMemoir,
}: {
  memoir: Memoir
  onOpen: (memoir: Memoir) => void
  onPlayCinema: (memoir: Memoir) => void
  onDeleteMemoir: (memoirId: string) => void
}) {
  return (
    <article className="library-card">
      <button type="button" className="library-card-open" onClick={() => onOpen(memoir)} aria-label={`Open ${memoir.title}`}>
        <span className="library-card-media">
          {memoir.assets[0]?.dataUrl
            ? <img className="photo" src={memoir.assets[0].dataUrl} alt="" loading="lazy" decoding="async" />
            : <span className="library-card-placeholder"><ImageIcon aria-hidden="true" /></span>}
        </span>
        <span className="library-card-title">{memoir.title}</span>
      </button>
      <div className="library-card-footer">
        <p className="hint">{formatDate(memoir.createdAt)} · {countLabel(memoir.assets.length)}</p>
        <div className="library-card-actions">
          <button type="button" className="icon-btn" onClick={() => onPlayCinema(memoir)} aria-label={`Play ${memoir.title}`}>
            <PlayIcon aria-hidden="true" />
          </button>
          <button type="button" className="icon-btn is-danger" onClick={() => onDeleteMemoir(memoir.id)} aria-label={`Delete ${memoir.title}`}>
            <TrashIcon aria-hidden="true" />
          </button>
        </div>
      </div>
    </article>
  )
})

export function ArchiveScreen({
  archiveReady,
  isEdgeAi = false,
  memoirs,
  onCreate,
  onOpen,
  onPlayCinema,
  onOpenSampleRoll,
  onDeleteMemoir,
  onImport,
}: ArchiveScreenProps) {
  const [query, setQuery] = useState('')
  const filteredMemoirs = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase()
    if (!normalizedQuery) return memoirs
    return memoirs.filter((memoir) =>
      memoir.title.toLowerCase().includes(normalizedQuery)
      || memoir.summary.toLowerCase().includes(normalizedQuery)
      || memoir.notes.toLowerCase().includes(normalizedQuery),
    )
  }, [memoirs, query])

  if (!archiveReady || memoirs.length === 0) {
    return (
      <section className="screen library-screen">
        <EmptyArchive archiveReady={archiveReady} isEdgeAi={isEdgeAi} onCreate={onCreate} onOpenSampleRoll={onOpenSampleRoll} onImport={onImport} />
      </section>
    )
  }

  return (
    <section className="screen library-screen">
      <header className="library-header">
        <div>
          <h1 className="screen-title">Library</h1>
          <p className="hint">{memoirs.length} {memoirs.length === 1 ? 'memoir' : 'memoirs'}, saved {isEdgeAi ? 'in this browser' : 'on this device'}</p>
        </div>
        <ImportButton onImport={onImport} compact />
      </header>

      {memoirs.length >= 6 ? (
        <label className="library-search">
          <SearchIcon aria-hidden="true" />
          <input className="input" type="search" value={query} onChange={(event) => setQuery(event.target.value)} aria-label="Search your memoirs" placeholder="Search your memoirs" />
        </label>
      ) : null}

      {filteredMemoirs.length === 0 ? (
        <div className="library-no-results">
          <p>No memoirs match “{query}”.</p>
          <button type="button" className="link-btn" onClick={() => setQuery('')}>Clear search</button>
        </div>
      ) : (
        <div className="library-grid">
          {filteredMemoirs.map((memoir) => (
            <ArchiveCard key={memoir.id} memoir={memoir} onOpen={onOpen} onPlayCinema={onPlayCinema} onDeleteMemoir={onDeleteMemoir} />
          ))}
        </div>
      )}
    </section>
  )
}
