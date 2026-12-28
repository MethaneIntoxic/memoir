import { MOBILE_IMAGE_LONGEST_SIDE } from './assets.ts'
import { createId } from './ids.ts'
import type { Asset } from './types.ts'

/** What the photo dialog changes: quarter turns to the right, the shape (width over height, null for the photo's own), and where the crop sits. */
export type PhotoEdit = {
  turns: 0 | 1 | 2 | 3
  shape: number | null
  /** 1 shows as much of the photo as the shape allows. */
  zoom: number
  /** Where the crop lies in the room it has: 0 is the left or top edge, 1 the right or bottom one. */
  x: number
  y: number
}

export const NO_PHOTO_EDIT: PhotoEdit = { turns: 0, shape: null, zoom: 1, x: 0.5, y: 0.5 }
export const MAX_PHOTO_ZOOM = 4
/** A photo is stored again after an edit, so it is kept a little better than the first time. */
const EDITED_JPEG_QUALITY = 0.85

export const PHOTO_SHAPES: ReadonlyArray<{ label: string; shape: number | null }> = [
  { label: 'Whole photo', shape: null },
  { label: 'Square', shape: 1 },
  { label: 'Tall', shape: 4 / 5 },
  { label: 'Wide', shape: 3 / 2 },
]

export type CropBox = { left: number; top: number; width: number; height: number; turnedWidth: number; turnedHeight: number }

const within = (value: number, low: number, high: number) => Math.min(high, Math.max(low, Number.isFinite(value) ? value : low))

/** The part of the turned photo that is kept, in its pixels. */
export function cropBox(width: number, height: number, edit: PhotoEdit): CropBox {
  const sideways = edit.turns % 2 === 1
  const turnedWidth = sideways ? height : width
  const turnedHeight = sideways ? width : height
  const shape = edit.shape ?? turnedWidth / turnedHeight
  const zoom = within(edit.zoom, 1, MAX_PHOTO_ZOOM)
  const boxWidth = Math.min(turnedWidth, turnedHeight * shape) / zoom
  const boxHeight = boxWidth / shape
  return {
    left: (turnedWidth - boxWidth) * within(edit.x, 0, 1),
    top: (turnedHeight - boxHeight) * within(edit.y, 0, 1),
    width: boxWidth,
    height: boxHeight,
    turnedWidth,
    turnedHeight,
  }
}

/** Moves the crop by a drag of `dx`, `dy` (in the photo's pixels): the photo follows the finger, so the crop goes the other way. */
export function dragCrop(width: number, height: number, edit: PhotoEdit, dx: number, dy: number): PhotoEdit {
  const box = cropBox(width, height, edit)
  const roomX = box.turnedWidth - box.width
  const roomY = box.turnedHeight - box.height
  return {
    ...edit,
    x: roomX > 0.5 ? within((box.left - dx) / roomX, 0, 1) : edit.x,
    y: roomY > 0.5 ? within((box.top - dy) / roomY, 0, 1) : edit.y,
  }
}

export function changesPhoto(edit: PhotoEdit): boolean {
  return edit.turns !== 0 || edit.shape !== null || edit.zoom > 1
}

/** Draws the kept part over the whole canvas. The dialog's preview and the stored photo are both made by this. */
export function drawPhotoEdit(canvas: HTMLCanvasElement, image: CanvasImageSource, width: number, height: number, edit: PhotoEdit, longestSide = MOBILE_IMAGE_LONGEST_SIDE): void {
  const box = cropBox(width, height, edit)
  const scale = Math.min(1, longestSide / Math.max(box.width, box.height))
  canvas.width = Math.max(1, Math.round(box.width * scale))
  canvas.height = Math.max(1, Math.round(box.height * scale))
  const context = canvas.getContext('2d')
  if (!context) throw new Error('Canvas not available')
  context.scale(canvas.width / box.width, canvas.height / box.height)
  context.translate(-box.left, -box.top)
  if (edit.turns === 1) context.translate(box.turnedWidth, 0)
  else if (edit.turns === 2) context.translate(box.turnedWidth, box.turnedHeight)
  else if (edit.turns === 3) context.translate(0, box.turnedHeight)
  context.rotate((edit.turns * Math.PI) / 2)
  context.drawImage(image, 0, 0, width, height)
}

export function loadPhoto(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error("That photo couldn't be opened."))
    image.src = dataUrl
  })
}

/** The edited photo as a new asset. It gets an id of its own, so nothing that remembers the old one by its id shows the wrong picture. */
export function renderPhotoEdit(source: Asset, image: HTMLImageElement, edit: PhotoEdit): Asset {
  const canvas = document.createElement('canvas')
  drawPhotoEdit(canvas, image, image.naturalWidth, image.naturalHeight, edit)
  return { ...source, id: createId(), dataUrl: canvas.toDataURL('image/jpeg', EDITED_JPEG_QUALITY), width: canvas.width, height: canvas.height }
}
