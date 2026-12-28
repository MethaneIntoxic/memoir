import assert from 'node:assert/strict'
import test from 'node:test'
import { choosePhotos, groupByDay, photoKey, sortPhotos, type CatchUpPhoto } from './catch-up.ts'

const photo = (name: string, day: string, time = ''): CatchUpPhoto => ({ id: name, file: new File(['x'], name, { type: 'image/jpeg' }), day, time, url: '' })

test('photos go into their days, latest day first, in the order they were taken, undated ones last', () => {
  const days = groupByDay([photo('IMG_10', '2026-05-01'), photo('z', ''), photo('IMG_2', '2026-05-01'), photo('late', '2026-05-02', '18:00:00'), photo('a-early', '2026-05-02', '07:00:00')])
  assert.deepEqual(days.map(({ day, photos }) => [day, photos.map(({ id }) => id)]), [
    ['2026-05-02', ['a-early', 'late']], ['2026-05-01', ['IMG_2', 'IMG_10']], ['', ['z']],
  ])
})

test('shots seconds apart are one moment', () => {
  const burst = [photo('1', 'd', '10:00:00'), photo('2', 'd', '10:00:02'), photo('3', 'd', '10:00:04'), photo('4', 'd', '11:00:00')]
  assert.deepEqual([...choosePhotos(burst)], ['2', '4'])
})

test('a long day is ten photos from its first to its last', () => {
  const many = Array.from({ length: 63 }, (_, index) => photo(`p${index}`, 'd', `${String(8 + Math.floor(index / 6)).padStart(2, '0')}:${index % 6}0:00`))
  const chosen = [...choosePhotos(many)]
  assert.equal(chosen.length, 10)
  assert.equal(chosen[0], 'p0')
  assert.equal(chosen[9], 'p62')
  assert.deepEqual([...choosePhotos(many, 1)], ['p0'])
})

test('without times every photo is its own moment', () => {
  assert.equal(choosePhotos(Array.from({ length: 7 }, (_, index) => photo(`p${index}`, 'd'))).size, 7)
  assert.equal(choosePhotos([]).size, 0)
})

test('files that are not photos are left out, and a photo with no date has none', async () => {
  let id = 0
  const seen: number[] = []
  const files = [new File(['text'], 'notes.txt', { type: 'text/plain' }), new File(['nothing'], 'a.jpg', { type: 'image/jpeg' })]
  const found = await sortPhotos(files, { makeId: () => String(id += 1), makeUrl: () => 'blob:x', onProgress: (done) => seen.push(done) })
  assert.deepEqual(found.map(({ file, day, time }) => [file.name, day, time]), [['a.jpg', '', '']])
  assert.deepEqual(seen, [1])
  assert.notEqual(photoKey(files[0]!), photoKey(files[1]!))
})

test('stopping leaves the rest unread', async () => {
  const controller = new AbortController()
  controller.abort()
  assert.deepEqual(await sortPhotos([new File(['x'], 'a.jpg', { type: 'image/jpeg' })], { makeId: () => '1', makeUrl: () => '', signal: controller.signal }), [])
})
