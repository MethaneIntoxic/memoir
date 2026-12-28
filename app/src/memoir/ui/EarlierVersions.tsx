import { useEffect, useState } from 'react'
import type { MemoirVersion } from '../extras.ts'
import type { Memoir } from '../types.ts'

const savedAt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

function formatSavedAt(iso: string): string {
  const time = Date.parse(iso)
  return Number.isNaN(time) ? '' : savedAt.format(time)
}

/** The texts this memoir had before, newest first. Nothing is shown when there are none. */
export function EarlierVersions({ memoirId, savedCount, onLoad, onBringBack }: {
  memoirId: string
  /** Changes after each save, which is when there may be one more. */
  savedCount: string
  onLoad: (memoirId: string) => Promise<MemoirVersion[]>
  onBringBack: (version: Memoir) => void
}) {
  const [versions, setVersions] = useState<MemoirVersion[]>([])

  useEffect(() => {
    let cancelled = false
    onLoad(memoirId).then((found) => { if (!cancelled) setVersions(found) }, () => undefined)
    return () => { cancelled = true }
  }, [memoirId, savedCount, onLoad])

  if (!versions.length) return null

  return (
    <section className="editor-versions">
      <h2 className="screen-title">Earlier versions</h2>
      <ol role="list">
        {versions.map(({ at, memoir }) => (
          <li key={at}>
            <details>
              <summary>
                <time dateTime={at}>{formatSavedAt(at)}</time>
                <span>{memoir.title}</span>
              </summary>
              <div className="editor-version">
                {memoir.summary ? <p>{memoir.summary}</p> : null}
                {memoir.quote ? <blockquote>{memoir.quote}</blockquote> : null}
                <ol role="list">
                  {memoir.sections.map((section) => {
                    const photo = memoir.assets.find((asset) => asset.id === section.assetId)
                    return (
                      <li key={section.id}>
                        {photo ? <img className="photo" src={photo.dataUrl} alt="" width={64} height={64} loading="lazy" decoding="async" /> : null}
                        <div>
                          <strong>{section.caption}</strong>
                          <p>{section.body}</p>
                        </div>
                      </li>
                    )
                  })}
                </ol>
                <button type="button" className="btn btn-secondary btn-sm" onClick={() => onBringBack(memoir)} aria-label={`Bring back the version from ${formatSavedAt(at)}`}>
                  Bring back
                </button>
              </div>
            </details>
          </li>
        ))}
      </ol>
    </section>
  )
}
