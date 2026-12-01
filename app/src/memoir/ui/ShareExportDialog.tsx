import { useEffect, useMemo, useRef, useState } from 'react'
import {
  binaryShareFileToBlob,
  canWebShareFiles,
  downloadBinaryFileDirect,
  isNativeMobile,
  shareBinaryFilesViaWebShare,
  type BinaryShareFile,
} from '../../platform/export-adapter.ts'
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  BookOpenIcon,
  FilePdfIcon,
  FileTextIcon,
  GridIcon,
  ImagesSquareIcon,
  VideoIcon,
  XIcon,
} from './icons.tsx'

type ShareAction = 'pdf' | 'web' | 'portable' | 'slides' | 'slides-zip' | 'poster' | 'reel'

type ProofTray =
  | { kind: 'slides'; files: BinaryShareFile[] }
  | { kind: 'poster'; file: BinaryShareFile }
  | { kind: 'reel'; file: BinaryShareFile }

type ShareExportDialogProps = {
  memoirTitle: string
  includeExportStamp: boolean
  onToggleExportStamp: () => void
  onClose: () => void
  onPrintPdf: () => void | Promise<void>
  onExportHtml: () => void | Promise<void>
  onExportPortable: () => void | Promise<void>
  onExportSlidesZip: () => void | Promise<void>
  onPrepareSlides: () => Promise<BinaryShareFile[]>
  onPreparePoster: () => Promise<BinaryShareFile>
  onPrepareReel: (onProgress?: (pct: number) => void) => Promise<BinaryShareFile>
}

const actionLabels: Record<ShareAction, string> = {
  pdf: 'Print dialog opened.',
  web: 'Web page saved.',
  portable: 'Backup file saved.',
  slides: 'Images saved.',
  'slides-zip': 'Images downloaded.',
  poster: 'Poster ready.',
  reel: 'Video ready.',
}

function friendlyExportError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.startsWith('invalid-portable-memoir-asset')) {
    return 'A photo could not be added to the backup file. Add it again and try once more.'
  }
  if (message === 'cinema-reel-unsupported') {
    return 'This browser cannot make a video. Try the poster or carousel images instead.'
  }
  if (message === 'print-preview-blocked') {
    return 'Your browser blocked the print window. Allow pop-ups for this site and try again.'
  }
  if (message.includes('canvas') || message.includes('image')) {
    return 'A photo could not be prepared. Add it again and try once more.'
  }
  if (message.startsWith('native-export-')) {
    return 'The share sheet could not open. Your memoir is safe. Please try again.'
  }
  return 'That could not be saved. Your memoir is safe. Please try again.'
}

export function ShareExportDialog({
  memoirTitle,
  includeExportStamp,
  onToggleExportStamp,
  onClose,
  onPrintPdf,
  onExportHtml,
  onExportPortable,
  onExportSlidesZip,
  onPrepareSlides,
  onPreparePoster,
  onPrepareReel,
}: ShareExportDialogProps) {
  const closeButton = useRef<HTMLButtonElement>(null)
  const [busyAction, setBusyAction] = useState<ShareAction | null>(null)
  const [reelPct, setReelPct] = useState(0)
  const [message, setMessage] = useState('')
  const [isError, setIsError] = useState(false)
  const [proofTray, setProofTray] = useState<ProofTray | null>(null)
  const [previewUrls, setPreviewUrls] = useState<string[]>([])
  const nativeMobile = isNativeMobile()

  const trayFiles = useMemo(() => {
    if (!proofTray) return [] as BinaryShareFile[]
    return proofTray.kind === 'slides' ? proofTray.files : [proofTray.file]
  }, [proofTray])

  useEffect(() => {
    if (!trayFiles.length) return
    let cancelled = false
    const urls: string[] = []
    // Publish previews only after the effect survives Strict Mode's setup and cleanup replay.
    queueMicrotask(() => {
      if (cancelled) return
      for (const file of trayFiles) {
        urls.push(URL.createObjectURL(binaryShareFileToBlob(file)))
      }
      setPreviewUrls(urls)
    })
    return () => {
      cancelled = true
      urls.forEach((url) => URL.revokeObjectURL(url))
    }
  }, [trayFiles])

  const supportsNativeShareSheet = useMemo(() => canWebShareFiles(trayFiles), [trayFiles])

  useEffect(() => {
    closeButton.current?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busyAction) onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [busyAction, onClose])

  async function runDirectAction(action: ShareAction, callback: () => void | Promise<void>) {
    setBusyAction(action)
    setReelPct(0)
    setMessage('')
    setIsError(false)
    try {
      await callback()
      setMessage(action === 'pdf' && nativeMobile ? 'Printable page ready to share.' : actionLabels[action])
    } catch (error) {
      setIsError(true)
      setMessage(friendlyExportError(error))
    } finally {
      setBusyAction(null)
    }
  }

  async function handlePrepareSlides() {
    if (isNativeMobile()) {
      await runDirectAction('slides', onExportSlidesZip)
      return
    }
    setBusyAction('slides')
    setMessage('')
    setIsError(false)
    try {
      const files = await onPrepareSlides()
      setProofTray({ kind: 'slides', files })
      setMessage(`${files.length} images ready.`)
    } catch (error) {
      setIsError(true)
      setMessage(friendlyExportError(error))
    } finally {
      setBusyAction(null)
    }
  }

  async function handlePreparePoster() {
    setBusyAction('poster')
    setMessage('')
    setIsError(false)
    try {
      const file = await onPreparePoster()
      if (isNativeMobile()) {
        await runDirectAction('poster', async () => {
          const { deliverBinaryFile } = await import('../../platform/export-adapter.ts')
          await deliverBinaryFile(file.name, file.content, file.mimeType)
        })
        return
      }
      setProofTray({ kind: 'poster', file })
      setMessage('Poster ready.')
    } catch (error) {
      setIsError(true)
      setMessage(friendlyExportError(error))
    } finally {
      setBusyAction(null)
    }
  }

  async function handlePrepareReel() {
    setBusyAction('reel')
    setReelPct(0)
    setMessage('')
    setIsError(false)
    try {
      const file = await onPrepareReel(setReelPct)
      if (isNativeMobile()) {
        const { deliverBinaryFile } = await import('../../platform/export-adapter.ts')
        await deliverBinaryFile(file.name, file.content, file.mimeType)
        setMessage(actionLabels.reel)
        return
      }
      setProofTray({ kind: 'reel', file })
      setMessage('Video ready.')
    } catch (error) {
      setIsError(true)
      setMessage(friendlyExportError(error))
    } finally {
      setBusyAction(null)
    }
  }

  async function handleShareTrayFiles(files: BinaryShareFile[]) {
    setIsError(false)
    try {
      const result = await shareBinaryFilesViaWebShare(files, memoirTitle)
      if (result === 'shared') {
        setMessage(files.length > 1 ? `${files.length} images shared.` : 'Shared.')
      } else if (result === 'cancelled') {
        setMessage('Sharing was cancelled. Your files are still ready.')
      } else {
        files.forEach((file) => downloadBinaryFileDirect(file))
        setMessage(files.length > 1 ? `${files.length} images downloaded.` : `${files[0]?.name || 'File'} downloaded.`)
      }
    } catch {
      files.forEach((file) => downloadBinaryFileDirect(file))
      setMessage('File downloaded.')
    }
  }

  const busy = busyAction !== null

  function optionRow(
    action: ShareAction,
    Icon: typeof ImagesSquareIcon,
    title: string,
    description: string,
    onClick: () => void,
    progress: string,
  ) {
    return (
      <li>
        <button type="button" className="share-option" onClick={onClick} disabled={busy}>
          <span className="share-option-icon"><Icon aria-hidden="true" /></span>
          <span className="share-option-copy">
            <strong aria-live={busyAction === action ? 'polite' : undefined}>{busyAction === action ? progress : title}</strong>
            <span className="hint">{description}</span>
          </span>
          {busyAction === action ? <span className="share-spinner" aria-hidden="true" /> : <ArrowRightIcon className="share-option-arrow" aria-hidden="true" />}
        </button>
      </li>
    )
  }

  return (
    <div className="dialog-backdrop">
      <section
        className="dialog share-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-dialog-title"
        aria-describedby="share-dialog-description"
      >
        <button
          ref={closeButton}
          type="button"
          className="icon-btn dialog-close"
          onClick={onClose}
          disabled={busy}
          aria-label="Close"
        >
          <XIcon aria-hidden="true" />
        </button>

        {proofTray ? (
          <div className="proof-tray">
            <div className="proof-tray-head">
              <button
                type="button"
                className="btn btn-quiet btn-sm"
                onClick={() => {
                  setProofTray(null)
                  setPreviewUrls([])
                  setMessage('')
                  setIsError(false)
                }}
                disabled={busy}
              >
                <ArrowLeftIcon aria-hidden="true" />
                <span>All options</span>
              </button>
              <h2 className="proof-tray-title" id="share-dialog-title">
                {proofTray.kind === 'slides'
                  ? `${proofTray.files.length} images ready`
                  : proofTray.kind === 'poster'
                    ? 'Poster ready'
                    : 'Video ready'}
              </h2>
              <p className="sr-only" id="share-dialog-description">{memoirTitle}</p>
            </div>

            {proofTray.kind === 'slides' ? (
              <>
                <div className="proof-slides-container">
                  <div className="proof-slides-strip" role="region" aria-label="Carousel image previews" tabIndex={0}>
                    {proofTray.files.map((file, idx) => (
                      <figure key={file.name} className="proof-slide-thumb">
                        <img src={previewUrls[idx]} alt={`Carousel image ${idx + 1}`} />
                        <figcaption>
                          <span>{idx + 1}</span>
                          <button
                            type="button"
                            className="btn btn-secondary btn-sm"
                            onClick={() => void handleShareTrayFiles([file])}
                            disabled={busy}
                          >
                            {supportsNativeShareSheet ? 'Share' : 'Download'}
                          </button>
                        </figcaption>
                      </figure>
                    ))}
                  </div>
                </div>
                <p className="hint proof-mobile-hint">On a phone, Share opens your share sheet so you can save to Photos or post directly. You can also touch and hold an image to save it.</p>
                <div className="proof-tray-actions">
                  <button type="button" className="btn btn-primary btn-block" onClick={() => void handleShareTrayFiles(proofTray.files)} disabled={busy}>
                    {supportsNativeShareSheet ? `Share all ${proofTray.files.length}` : `Download all ${proofTray.files.length}`}
                  </button>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void runDirectAction('slides-zip', onExportSlidesZip)}
                    disabled={busy}
                  >
                    {busyAction === 'slides-zip' ? 'Saving…' : 'Download as .zip'}
                  </button>
                </div>
              </>
            ) : proofTray.kind === 'poster' ? (
              <>
                <div className="proof-single-preview">
                  <img src={previewUrls[0]} alt={`Poster for ${memoirTitle}`} />
                </div>
                <p className="hint proof-mobile-hint">On a phone, Share opens your share sheet so you can save to Photos or post directly. You can also touch and hold an image to save it.</p>
                <div className="proof-tray-actions">
                  <button type="button" className="btn btn-primary btn-block" onClick={() => void handleShareTrayFiles([proofTray.file])} disabled={busy}>
                    {supportsNativeShareSheet ? 'Share' : 'Download'}
                  </button>
                  {supportsNativeShareSheet ? (
                    <button type="button" className="btn btn-secondary" onClick={() => downloadBinaryFileDirect(proofTray.file)} disabled={busy}>
                      Download file
                    </button>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <div className="proof-single-preview">
                  <video src={previewUrls[0]} controls playsInline loop />
                </div>
                <p className="hint proof-mobile-hint">On a phone, Share opens your share sheet so you can save the video or post it directly.</p>
                <div className="proof-tray-actions">
                  <button type="button" className="btn btn-primary btn-block" onClick={() => void handleShareTrayFiles([proofTray.file])} disabled={busy}>
                    {supportsNativeShareSheet ? 'Share video' : 'Download video'}
                  </button>
                  {supportsNativeShareSheet ? (
                    <button type="button" className="btn btn-secondary" onClick={() => downloadBinaryFileDirect(proofTray.file)} disabled={busy}>
                      Download file
                    </button>
                  ) : null}
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <header className="dialog-header">
              <h2 className="dialog-title" id="share-dialog-title">Share or keep</h2>
              <p className="share-dialog-description" id="share-dialog-description">{memoirTitle}</p>
            </header>

            <div className="share-options">
              <section className="share-group" aria-labelledby="share-post-heading">
                <h3 className="label" id="share-post-heading">Post it</h3>
                <ul>
                  {optionRow('slides', ImagesSquareIcon, 'Carousel images', 'One 4:5 image per photo, for Instagram or TikTok.', () => void handlePrepareSlides(), 'Making images…')}
                  {optionRow('reel', VideoIcon, 'Video', 'A slideshow with your song, for Reels or TikTok.', () => void handlePrepareReel(), `Making video… ${reelPct}%`)}
                  {optionRow('poster', GridIcon, 'Poster', 'All your photos and the title on one 4:5 image.', () => void handlePreparePoster(), 'Making poster…')}
                </ul>
              </section>

              <section className="share-group" aria-labelledby="share-keep-heading">
                <h3 className="label" id="share-keep-heading">Keep it</h3>
                <ul>
                  {optionRow('web', FileTextIcon, 'Web page', 'One .html file that opens in any browser.', () => void runDirectAction('web', onExportHtml), 'Saving…')}
                  {optionRow(
                    'pdf',
                    FilePdfIcon,
                    nativeMobile ? 'Printable page' : 'Print or PDF',
                    nativeMobile ? 'A print-ready page you can send to Files, Mail or a printer app.' : "Opens your browser's print dialog.",
                    () => void runDirectAction('pdf', onPrintPdf),
                    nativeMobile ? 'Preparing…' : 'Opening print dialog…',
                  )}
                  {optionRow('portable', BookOpenIcon, 'Backup file', 'A .memoir file you can open in Memoir again later.', () => void runDirectAction('portable', onExportPortable), 'Saving…')}
                </ul>
              </section>
            </div>

            <footer className="dialog-footer share-dialog-footer">
              <label className="share-stamp-toggle">
                <input type="checkbox" checked={includeExportStamp} onChange={onToggleExportStamp} disabled={busy} />
                <span>Add a small “Made with Memoir” line to images</span>
              </label>
            </footer>
          </>
        )}

        {message ? (
          <p className={isError ? 'share-message is-error' : 'share-message'} role="status" aria-live="polite">
            {message}
          </p>
        ) : null}
      </section>
    </div>
  )
}
