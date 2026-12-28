import assert from 'node:assert/strict'
import test from 'node:test'
import { changesPhoto, cropBox, dragCrop, NO_PHOTO_EDIT } from './photo-edit.ts'

const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.001, `${actual} is not ${expected}`)

test('nothing changed keeps the whole photo', () => {
  const box = cropBox(1200, 800, NO_PHOTO_EDIT)
  assert.deepEqual([box.left, box.top, box.width, box.height], [0, 0, 1200, 800])
  assert.equal(changesPhoto(NO_PHOTO_EDIT), false)
  assert.equal(changesPhoto({ ...NO_PHOTO_EDIT, x: 0 }), false)
  assert.equal(changesPhoto({ ...NO_PHOTO_EDIT, turns: 2 }), true)
})

test('a turn swaps the sides', () => {
  const box = cropBox(1200, 800, { ...NO_PHOTO_EDIT, turns: 1 })
  assert.deepEqual([box.width, box.height], [800, 1200])
})

test('a shape takes the largest part that fits, in the middle, and zoom takes less', () => {
  const square = cropBox(1200, 800, { ...NO_PHOTO_EDIT, shape: 1 })
  assert.deepEqual([square.left, square.top, square.width, square.height], [200, 0, 800, 800])
  const tall = cropBox(1200, 800, { ...NO_PHOTO_EDIT, shape: 4 / 5 })
  close(tall.width, 640)
  close(tall.height, 800)
  const close2 = cropBox(1200, 800, { ...NO_PHOTO_EDIT, shape: 1, zoom: 2, x: 1, y: 1 })
  assert.deepEqual([close2.left, close2.top, close2.width], [800, 400, 400])
})

test('a drag moves the photo with the finger and stops at its edge', () => {
  const edit = { ...NO_PHOTO_EDIT, shape: 1 }
  const moved = dragCrop(1200, 800, edit, 100, 50)
  close(cropBox(1200, 800, moved).left, 100)
  assert.equal(moved.y, 0.5, 'there is no room to move up or down')
  assert.equal(dragCrop(1200, 800, edit, 5000, 0).x, 0)
  assert.equal(dragCrop(1200, 800, edit, -5000, 0).x, 1)
})

test('odd numbers stay inside the photo', () => {
  const box = cropBox(1200, 800, { turns: 0, shape: 1, zoom: 99, x: -3, y: Number.NaN })
  assert.equal(box.width, 200)
  assert.equal(box.left, 0)
  assert.equal(box.top, 0)
})
