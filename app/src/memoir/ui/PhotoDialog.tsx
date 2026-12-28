import { useEffect, useId, useRef, useState, type ChangeEvent, type PointerEvent } from 'react'
import { sanitizeImage } from '../assets.ts'
import { changesPhoto, cropBox, dragCrop, drawPhotoEdit, loadPhoto, MAX_PHOTO_ZOOM, NO_PHOTO_EDIT, PHOTO_SHAPES, renderPhotoEdit, type PhotoEdit } from '../photo-edit.ts'
import type { Asset } from '../types.ts'
import { XIcon } from './icons.tsx'
import { keepTabInside } from './modal-focus.ts'

const PREVIEW_SIDE = 640

/** Turn, crop or replace one photo. The memoir changes only on "Use photo". */
export function PhotoDialog({ asset, onUse, onCancel }: { asset: Asset; onUse: (asset: Asset) => void; onCancel: () => void }) {
  const [source, setSource] = useState(asset)
  const [image, setImage] = useState<HTMLImageElement | null>(null)
  const [edit, setEdit] = useState<PhotoEdit>(NO_PHOTO_EDIT)
  const [error, setError] = useState('')
  const [isOpening, setIsOpening] = useState(false)
  const dialogRef = useRef<HTMLDialogElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const fileRef = useRef<HTMLInputElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = dialogRef.current
    if (dialog && !dialog.open) dialog.showModal()
    return () => { if (dialog?.open) dialog.close() }
  }, [])

  useEffect(() => {
    let cancelled = false
    loadPhoto(source.dataUrl).then(
      (loaded) => { if (!cancelled) setImage(loaded) },
      () => { if (!cancelled) setError("That photo couldn't be opened. Choose another one.") },
    )
    return () => { cancelled = true }
  }, [source])

  useEffect(() => {
    if (image && canvasRef.current) drawPhotoEdit(canvasRef.current, image, image.naturalWidth, image.naturalHeight, edit, PREVIEW_SIDE)
  }, [image, edit])

  const box = image ? cropBox(image.naturalWidth, image.naturalHeight, edit) : null
  const canMoveAcross = box !== null && box.turnedWidth - box.width > 0.5
  const canMoveDown = box !== null && box.turnedHeight - box.height > 0.5

  async function chooseAnother(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]
    event.target.value = ''
    if (!file) return
    setError('')
    setIsOpening(true)
    try {
      const next = await sanitizeImage(file)
      setImage(null)
      setEdit(NO_PHOTO_EDIT)
      setSource(next)
    } catch {
      setError("That photo couldn't be opened. Choose another one.")
    } finally {
      setIsOpening(false)
    }
  }

  function moveDrag(event: PointerEvent<HTMLCanvasElement>) {
    const from = drag.current
    if (!from || !image || !box) return
    const shown = event.currentTarget.getBoundingClientRect()
    const perPixel = box.width / Math.max(1, shown.width)
    const dx = (event.clientX - from.x) * perPixel
    const dy = (event.clientY - from.y) * perPixel
    drag.current = { x: event.clientX, y: event.clientY }
    setEdit((current) => dragCrop(image.naturalWidth, image.naturalHeight, current, dx, dy))
  }

  function use() {
    if (!image) return
    try {
      onUse(changesPhoto(edit) ? renderPhotoEdit(source, image, edit) : source)
    } catch {
      setError("That didn't work. Try again.")
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="dialog confirm-dialog seal-dialog photo-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => { event.preventDefault(); onCancel() }}
      onKeyDown={(event) => { keepTabInside(event.nativeEvent, event.currentTarget) }}
    >
      <button type="button" className="icon-btn dialog-close" onClick={onCancel} aria-label="Cancel">
        <XIcon aria-hidden="true" />
      </button>
      <header className="dialog-header">
        <h2 id={titleId} className="dialog-title">Change photo</h2>
      </header>

      <div className="photo-dialog-stage">
        <canvas
          ref={canvasRef}
          role="img"
          aria-label={source.name}
          className={canMoveAcross || canMoveDown ? 'is-movable' : undefined}
          onPointerDown={(event) => { drag.current = { x: event.clientX, y: event.clientY }; event.currentTarget.setPointerCapture(event.pointerId) }}
          onPointerMove={moveDrag}
          onPointerUp={() => { drag.current = null }}
          onPointerCancel={() => { drag.current = null }}
        />
      </div>

      <div className="photo-dialog-tools">
        <div className="row">
          <button type="button" className="btn btn-secondary btn-sm" disabled={!image} onClick={() => setEdit((now) => ({ ...now, turns: ((now.turns + 3) % 4) as PhotoEdit['turns'] }))}>Turn left</button>
          <button type="button" className="btn btn-secondary btn-sm" disabled={!image} onClick={() => setEdit((now) => ({ ...now, turns: ((now.turns + 1) % 4) as PhotoEdit['turns'] }))}>Turn right</button>
          <button type="button" className="btn btn-quiet btn-sm" disabled={isOpening} onClick={() => fileRef.current?.click()}>Choose another photo</button>
          <input ref={fileRef} className="sr-only" type="file" accept="image/*" tabIndex={-1} aria-label="Choose another photo file" onChange={(event) => void chooseAnother(event)} />
        </div>
        <label className="field">
          <span className="field-label">Shape</span>
          <select className="input" disabled={!image} value={PHOTO_SHAPES.findIndex(({ shape }) => shape === edit.shape)}
            onChange={(event) => setEdit((now) => ({ ...now, shape: PHOTO_SHAPES[Number(event.target.value)]?.shape ?? null }))}>
            {PHOTO_SHAPES.map(({ label }, index) => <option key={label} value={index}>{label}</option>)}
          </select>
        </label>
        <label className="field">
          <span className="field-label">Closer</span>
          <input type="range" min={1} max={MAX_PHOTO_ZOOM} step={0.05} disabled={!image} value={edit.zoom} onChange={(event) => setEdit((now) => ({ ...now, zoom: Number(event.target.value) }))} />
        </label>
        {canMoveAcross ? (
          <label className="field">
            <span className="field-label">Left to right</span>
            <input type="range" min={0} max={1} step={0.01} value={edit.x} onChange={(event) => setEdit((now) => ({ ...now, x: Number(event.target.value) }))} />
          </label>
        ) : null}
        {canMoveDown ? (
          <label className="field">
            <span className="field-label">Top to bottom</span>
            <input type="range" min={0} max={1} step={0.01} value={edit.y} onChange={(event) => setEdit((now) => ({ ...now, y: Number(event.target.value) }))} />
          </label>
        ) : null}
        {error ? <p className="field-error" role="alert">{error}</p> : null}
      </div>

      <footer className="dialog-footer">
        <button type="button" className="btn btn-secondary" onClick={onCancel}>Cancel</button>
        <button type="button" className="btn btn-primary" onClick={use} disabled={!image || isOpening}>Use photo</button>
      </footer>
    </dialog>
  )
}
