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
  const [leadAsset, ...looseAssets] = sample.assets
  const leadSection = sample.sections[0]

  return (
    <div className="library-empty">
      <div className="library-hero">
        <div className="library-copy">
          <h1>
            A day of photos, <em>written down.</em>
          </h1>
          <p className="library-lead" aria-live="polite">
            {archiveReady
              ? 'Pick 3 to 10 photos from one day. Memoir writes a short story to go with them, in the voice you choose. Change anything, then keep it or share it.'
              : 'Opening your library…'}
          </p>
          <div className="library-actions">
            <button type="button" className="btn btn-primary btn-lg" onClick={onCreate}>Choose photos</button>
            <button type="button" className="btn btn-secondary btn-lg" onClick={onOpenSampleRoll}>See an example</button>
          </div>
          <label className="link-btn file-btn library-import">
            <span>or import a .memoir file</span>
            <input type="file" accept=".memoir,application/vnd.memoir+zip" onChange={onImport} />
          </label>
        </div>

        <button
          type="button"
          className="library-preview"
          onClick={onOpenSampleRoll}
          aria-label={`Open the example memoir, “${sample.title}”`}
        >
          <span className="library-preview-prints" aria-hidden="true">
            {looseAssets.slice(0, 2).map((asset) => (
              <img key={asset.id} className="photo" src={asset.dataUrl} alt="" />
            ))}
          </span>
          <span className="memoir-page theme-soft-archive library-preview-page">
            <span className="library-preview-meta">An example · {countLabel(sample.assets.length)}</span>
            <span className="library-preview-title">{sample.title}</span>
            {leadAsset ? <img className="photo library-preview-lead" src={leadAsset.dataUrl} alt="" /> : null}
            {leadSection ? (
              <>
                <span className="library-preview-caption">{leadSection.caption}</span>
                <span className="library-preview-body">{leadSection.body}</span>
              </>
            ) : null}
          </span>
          <span className="library-preview-cta">Open the example</span>
        </button>
      </div>

      <section className="library-how" aria-labelledby="library-how-title">
        <h2 id="library-how-title" className="sr-only">How it works</h2>
        <ol>
          <li>
            <span className="library-step-number" aria-hidden="true">1</span>
            <strong>Choose photos</strong>
            <span>Three to ten from one day, in the order it happened.</span>
          </li>
          <li>
            <span className="library-step-number" aria-hidden="true">2</span>
            <strong>Pick a voice</strong>
            <span>Romantic, playful, diary or editorial. Add a note if you like.</span>
          </li>
          <li>
            <span className="library-step-number" aria-hidden="true">3</span>
            <strong>Read, fix, share</strong>
            <span>Change any word, then post it, print it or keep it.</span>
          </li>
        </ol>
        <p className="library-privacy">
          <ShieldCheckIcon aria-hidden="true" />
          <span>{isEdgeAi
            ? "Photos are sent once to write the story and aren't stored. Your library stays in this browser. No account needed."
            : 'Everything, including the writing, happens on this device.'}</span>
        </p>
      </section>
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
