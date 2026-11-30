import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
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
  BookOpenIcon,
  DownloadSimpleIcon,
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
  themeClass: string
  chromaStyle?: CSSProperties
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
  pdf: 'Print or share opened',
  web: 'Interactive web zine exported',
  portable: 'Portable memoir exported',
  slides: 'Slides ready to share or save',
  'slides-zip': 'Desktop slide archive (.zip) downloaded',
  poster: 'Contact sheet ready to share or save',
  reel: 'Cinema story reel ready to share or save',
}

function friendlyExportError(error: unknown): string {
  const message = error instanceof Error ? error.message : ''
  if (message.startsWith('invalid-portable-memoir-asset')) {
    return 'One of this memoir’s photos could not be packaged. Re-import that photo and try again.'
  }
  if (message === 'cinema-reel-unsupported') {
    return 'This browser does not support local video reel recording. Try the Contact Sheet Poster or Carousel instead.'
  }
  if (message.includes('canvas') || message.includes('image')) {
    return 'A photo could not be rendered for export. Re-import it and try again.'
  }
  if (message.startsWith('native-export-')) {
    return 'The system share sheet could not open. Your memoir is still safe; please try again.'
  }
  return 'Export failed. Your memoir is still safe; please try again.'
}

export function ShareExportDialog({
  memoirTitle,
  themeClass,
  chromaStyle,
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

  // Object URLs for inline preview / long-press save on iOS & Android
  const previewUrls = useMemo(() => {
    if (!proofTray) return [] as string[]
    if (proofTray.kind === 'slides') {
      return proofTray.files.map((file) => URL.createObjectURL(binaryShareFileToBlob(file)))
    }
    return [URL.createObjectURL(binaryShareFileToBlob(proofTray.file))]
  }, [proofTray])

  useEffect(() => {
    return () => {
      previewUrls.forEach((url) => URL.revokeObjectURL(url))
    }
  }, [previewUrls])

  const trayFiles = useMemo(() => {
    if (!proofTray) return [] as BinaryShareFile[]
    return proofTray.kind === 'slides' ? proofTray.files : [proofTray.file]
  }, [proofTray])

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
      setMessage(actionLabels[action])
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
      setMessage(`${files.length} crisp PNG slides ready — tap Share to save directly to Photos, Instagram, or WhatsApp.`)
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
      setMessage('Contact sheet poster ready — share straight to Photos, WhatsApp, or AirDrop.')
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
      setMessage(`Video reel (${file.name.endsWith('.mp4') ? 'MP4' : 'WebM'}) ready to share or save.`)
    } catch (error) {
      setIsError(true)
      setMessage(friendlyExportError(error))
    } finally {
      setBusyAction(null)
    }
  }

  // Runs synchronously inside a fresh user tap so iOS Safari & Android Chrome never reject user activation!
  async function handleShareTrayFiles(files: BinaryShareFile[]) {
    setIsError(false)
    try {
      const result = await shareBinaryFilesViaWebShare(files, memoirTitle)
      if (result === 'shared') {
        setMessage(files.length > 1 ? `Shared ${files.length} images via your device share sheet.` : 'Shared via your device share sheet.')
      } else if (result === 'cancelled') {
        setMessage('Share cancelled — your renders are still ready below.')
      } else {
        files.forEach((file) => downloadBinaryFileDirect(file))
        setMessage(files.length > 1 ? `Saved ${files.length} images.` : `Saved ${files[0]?.name || 'file'}.`)
      }
    } catch {
      files.forEach((file) => downloadBinaryFileDirect(file))
      setMessage('Downloaded directly to your device.')
    }
  }

  return (
    <div className={`dialog-backdrop ${themeClass}`} style={chromaStyle}>
      <section
        className="share-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="share-dialog-title"
        aria-describedby="share-dialog-description"
      >
        <button
          ref={closeButton}
          type="button"
          className="dialog-close"
          onClick={onClose}
          disabled={busyAction !== null}
          aria-label="Close share and export"
        >
          <XIcon aria-hidden="true" />
        </button>

        {proofTray ? (
          <div className="proof-tray">
            <div className="proof-tray-head">
              <button
                type="button"
                className="soft-button compact-button"
                onClick={() => {
                  setProofTray(null)
                  setMessage('')
                  setIsError(false)
                }}
              >
                <ArrowLeftIcon />
                <span>All formats</span>
              </button>
              <span className="eyebrow">
                {proofTray.kind === 'slides'
                  ? `${proofTray.files.length} PNG SLIDES READY`
                  : proofTray.kind === 'poster'
                    ? 'CONTACT SHEET READY'
                    : proofTray.file.name.endsWith('.mp4')
                      ? 'MP4 REEL READY'
                      : 'VIDEO REEL READY'}
              </span>
            </div>

            {proofTray.kind === 'slides' ? (
              <>
                <div className="proof-slides-strip" aria-label="Rendered carousel slides">
                  {proofTray.files.map((file, idx) => (
                    <figure key={file.name} className="proof-slide-thumb">
                      <img src={previewUrls[idx]} alt={`Slide ${idx + 1}`} />
                      <figcaption>
                        <span>{String(idx + 1).padStart(2, '0')}</span>
                        <button
                          type="button"
                          className="pill-button"
                          onClick={() => void handleShareTrayFiles([file])}
                        >
                          {supportsNativeShareSheet ? 'Share' : 'Save'}
                        </button>
                      </figcaption>
                    </figure>
                  ))}
                </div>
                <p className="proof-mobile-hint">
                  On iPhone or Android, tap below to open the native Share Sheet (&ldquo;Save {proofTray.files.length} Images&rdquo;, Instagram, WhatsApp), or press &amp; hold any slide above.
                </p>
                <div className="proof-tray-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => void handleShareTrayFiles(proofTray.files)}
                  >
                    <DownloadSimpleIcon aria-hidden="true" />
                    <span>
                      {supportsNativeShareSheet
                        ? `Share / Save all ${proofTray.files.length} images`
                        : `Save all ${proofTray.files.length} PNG slides`}
                    </span>
                  </button>
                  <button
                    type="button"
                    className="soft-button compact-button"
                    onClick={() => void runDirectAction('slides-zip', onExportSlidesZip)}
                    disabled={busyAction !== null}
                  >
                    <span>{busyAction === 'slides-zip' ? 'Packing .zip…' : 'Download .zip (Desktop)'}</span>
                  </button>
                </div>
              </>
            ) : proofTray.kind === 'poster' ? (
              <>
                <div className="proof-single-preview">
                  <img src={previewUrls[0]} alt={`Contact sheet poster for ${memoirTitle}`} />
                </div>
                <p className="proof-mobile-hint">
                  Tap below to save straight to Camera Roll or send via WhatsApp / AirDrop — or press &amp; hold the image.
                </p>
                <div className="proof-tray-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => void handleShareTrayFiles([proofTray.file])}
                  >
                    <DownloadSimpleIcon aria-hidden="true" />
                    <span>{supportsNativeShareSheet ? 'Share / Save to Photos' : 'Save Contact Sheet PNG'}</span>
                  </button>
                  {supportsNativeShareSheet ? (
                    <button
                      type="button"
                      className="soft-button compact-button"
                      onClick={() => downloadBinaryFileDirect(proofTray.file)}
                    >
                      <span>Download file</span>
                    </button>
                  ) : null}
                </div>
              </>
            ) : (
              <>
                <div className="proof-single-preview">
                  <video src={previewUrls[0]} controls playsInline loop />
                </div>
                <div className="proof-tray-actions">
                  <button
                    type="button"
                    className="primary-button"
                    onClick={() => void handleShareTrayFiles([proofTray.file])}
                  >
                    <DownloadSimpleIcon aria-hidden="true" />
                    <span>
                      {supportsNativeShareSheet
                        ? 'Share / Save video'
                        : `Save ${proofTray.file.name.endsWith('.mp4') ? 'MP4' : 'WebM'} video`}
                    </span>
                  </button>
                  {supportsNativeShareSheet ? (
                    <button
                      type="button"
                      className="soft-button compact-button"
                      onClick={() => downloadBinaryFileDirect(proofTray.file)}
                    >
                      <span>Download file</span>
                    </button>
                  ) : null}
                </div>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="share-dialog-heading">
              <p className="eyebrow">PRINT LAB · ORDER SLIP · {memoirTitle}</p>
              <h2 id="share-dialog-title">Ready to press</h2>
              <p id="share-dialog-description">
                Share directly to Photos, Instagram, TikTok, or WhatsApp — no .zip required on iPhone or Android.
              </p>
            </div>

            <label className="share-stamp-toggle">
              <input
                type="checkbox"
                checked={includeExportStamp}
                onChange={onToggleExportStamp}
                disabled={busyAction !== null}
              />
              <span className="share-stamp-copy">
                <strong>Film-edge rebate stamp</strong>
                <small>MEMOIR 400 · memoir.memoir-press.workers.dev</small>
              </span>
            </label>

            <div className="share-options">
              <button
                className="is-primary"
                type="button"
                onClick={() => void handlePreparePoster()}
                disabled={busyAction !== null}
              >
                <span className="share-option-index">01</span>
                <GridIcon aria-hidden="true" />
                <span className="share-option-copy">
                  <strong>{busyAction === 'poster' ? 'Rendering contact sheet…' : 'Contact sheet poster (.png)'}</strong>
                  <small>SINGLE 4:5 IMAGE · 1-TAP SHARE TO PHOTOS / IG / WHATSAPP</small>
                </span>
                <DownloadSimpleIcon aria-hidden="true" />
              </button>

              <button
                className="is-viral"
                type="button"
                onClick={() => void handlePrepareSlides()}
                disabled={busyAction !== null}
              >
                <span className="share-option-index">02</span>
                <ImagesSquareIcon aria-hidden="true" />
                <span className="share-option-copy">
                  <strong>{busyAction === 'slides' ? 'Preparing social carousel...' : 'Instagram / TikTok carousel'}</strong>
                  <small>INDIVIDUAL 4:5 PNG SLIDES · NATIVE SHARE SHEET (NO ZIP)</small>
                </span>
                <DownloadSimpleIcon aria-hidden="true" />
              </button>

              <button
                className="is-viral"
                type="button"
                onClick={() => void handlePrepareReel()}
                disabled={busyAction !== null}
              >
                <span className="share-option-index">03</span>
                <VideoIcon aria-hidden="true" />
                <span className="share-option-copy">
                  <strong>
                    {busyAction === 'reel' ? `Rendering cinema reel (${reelPct}%)…` : 'Cinema story reel (MP4 / video)'}
                  </strong>
                  <small>KEN BURNS VIDEO + ATTACHED SONG · SHARE TO REELS / TIKTOK</small>
                </span>
                <DownloadSimpleIcon aria-hidden="true" />
              </button>

              <button type="button" onClick={() => void runDirectAction('web', onExportHtml)} disabled={busyAction !== null}>
                <span className="share-option-index">04</span>
                <FileTextIcon aria-hidden="true" />
                <span className="share-option-copy">
                  <strong>{busyAction === 'web' ? 'Preparing web memoir…' : 'Interactive HTML zine'}</strong>
                  <small>STANDALONE FILE · 3D FLIP + DARKROOM + AUDIO PLAYER</small>
                </span>
                <DownloadSimpleIcon aria-hidden="true" />
              </button>

              <button type="button" onClick={() => void runDirectAction('portable', onExportPortable)} disabled={busyAction !== null}>
                <span className="share-option-index">05</span>
                <BookOpenIcon aria-hidden="true" />
                <span className="share-option-copy">
                  <strong>{busyAction === 'portable' ? 'Packing memoir…' : 'Export portable .memoir'}</strong>
                  <small>RE-IMPORTABLE ARCHIVE BACKUP</small>
                </span>
                <DownloadSimpleIcon aria-hidden="true" />
              </button>

              <button type="button" onClick={() => void runDirectAction('pdf', onPrintPdf)} disabled={busyAction !== null}>
                <span className="share-option-index">06</span>
                <FilePdfIcon aria-hidden="true" />
                <span className="share-option-copy">
                  <strong>{busyAction === 'pdf' ? 'Opening print or share…' : 'Print / Save as PDF'}</strong>
                  <small>PRESS-READY BROADSHEET LAYOUT</small>
                </span>
                <DownloadSimpleIcon aria-hidden="true" />
              </button>
            </div>
          </>
        )}

        {message ? (
          <p className={isError ? 'dialog-message is-error' : 'dialog-message'} role="status">
            {message}
          </p>
        ) : null}
      </section>
    </div>
  )
}
