import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BUILD,
  describeUnreadableRecord,
  KNOWN_MEMOIR_FIELDS,
  readStoredRecord,
  sealedRecordIds,
  SEAL_AWARE,
  splitStoredRecords,
  toStoredRecords,
} from './stored-records.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'
import { parseMemoir } from './validation.ts'

type Raw = Record<string, unknown>

const stamp = () => ({ build: BUILD, fields: [...KNOWN_MEMOIR_FIELDS] })

/** A stored record: the sample memoir plus whatever a later build might have added. */
function rawRecord(extra: Raw = {}, id = 'memoir-1'): Raw {
  return { ...structuredClone(createSampleMemoir()), id, ...extra }
}

function read(raws: unknown[]) {
  return splitStoredRecords(raws).items
}

/** Saves `edit` over the records in `raws` the way storage does and returns what would be stored. */
function save(raws: unknown[], edit: (memoirs: Memoir[]) => Memoir[], derivedFrom: 'edit' | 'replace' = 'edit') {
  const items = read(raws)
  return toStoredRecords(edit(items.map(({ memoir }) => memoir)), items, derivedFrom) as Raw[]
}

function without(record: Raw, ...keys: string[]) {
  const copy = { ...record }
  for (const key of keys) delete copy[key]
  return copy
}

test('this is the step 2 form: seals are not understood', () => {
  assert.equal(SEAL_AWARE, false)
})

test('KNOWN_MEMOIR_FIELDS lists exactly the top-level fields of a fully populated memoir', () => {
  const full = parseMemoir({
    ...createSampleMemoir(),
    dayDate: '2026-04-24',
    feeling: 'good',
    sealedUntil: '2031-01-01',
    people: ['Mum'],
    places: ['Tokyo'],
    ownWords: 'A line of my own.',
    accentColor: '#112233',
    musicTrack: { kind: 'link', name: 'Song', url: 'https://example.com/a', provider: 'web' },
  })
  assert.ok(full)
  assert.deepEqual([...KNOWN_MEMOIR_FIELDS].sort(), Object.keys(full).sort())
})

test('S1: a record with a sealed or sealedUntil key is unreadable, even when it would parse', () => {
  for (const extra of [
    { sealedUntil: '2031-01-01' },
    { sealedUntil: 'a value from the future' },
    { sealedUntil: null },
    { sealed: { v: 1, memoir: {} } },
    { sealed: null },
  ]) {
    assert.ok(parseMemoir(rawRecord(extra)), 'the plain parser would show this memoir')
    assert.equal(readStoredRecord(rawRecord(extra)), null)
  }
  assert.ok(readStoredRecord(rawRecord()))
})

test('S1: a sealed record never shows its title and is kept verbatim through any save', () => {
  const sealed = rawRecord({ title: 'Secret title', sealedUntil: '2031-01-01' }, 'sealed-1')
  const plain = rawRecord({}, 'plain-1')
  assert.deepEqual(describeUnreadableRecord(sealed), { id: 'sealed-1', title: null })
  assert.deepEqual(describeUnreadableRecord({ id: 'x', title: 'Visible' }), { id: 'x', title: 'Visible' })

  const { items, unreadable } = splitStoredRecords([sealed, plain])
  assert.equal(items.length, 1)
  assert.deepEqual(unreadable, [sealed])
  const stored = [...toStoredRecords(items.map(({ memoir }) => ({ ...memoir, title: 'Edited' })), items), ...unreadable]
  assert.equal(stored[1], sealed)
})

test('the readable and unreadable sets are exactly the plain parser, apart from seals (corpus)', () => {
  let seed = 12345
  const random = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)]
  const fields = [...KNOWN_MEMOIR_FIELDS, 'sealed', 'sealedUntil', 'feeling', '_w', 'people']
  const values: unknown[] = [null, 0, 1, '', 'x', 'noir-journal', 'romantic', [], {}, [{}], '2031-01-01', '#abcdef', true, { kind: 'link', url: 'https://example.com' }]

  let readable = 0
  let sealedOut = 0
  for (let index = 0; index < 4000; index += 1) {
    const record: unknown = random() < 0.03 ? pick([null, 'junk', 7, [], undefined]) : rawRecord()
    if (typeof record === 'object' && record !== null && !Array.isArray(record)) {
      for (let change = Math.floor(random() * 4); change > 0; change -= 1) {
        const field = pick(fields)
        if (random() < 0.4) delete (record as Raw)[field]
        else (record as Raw)[field] = pick(values)
      }
    }

    const plain = parseMemoir(record)
    const hasSeal = typeof record === 'object' && record !== null && ('sealed' in record || 'sealedUntil' in record)
    const result = readStoredRecord(record)
    if (plain && !hasSeal) {
      readable += 1
      assert.deepEqual(result?.memoir, plain)
      assert.equal(result?.raw, record)
    } else {
      if (plain) sealedOut += 1
      assert.equal(result, null)
    }
  }
  assert.ok(readable > 500 && sealedOut > 100, `corpus too thin: ${readable} readable, ${sealedOut} sealed`)
})

test('an untouched save writes every raw record back byte for byte, and with no stamp', () => {
  const raws = [rawRecord({ feeling: 'wistful', future: { a: [1] } }, 'a'), rawRecord({ title: 'B' }, 'b')]
  const stored = save(raws, (memoirs) => [...memoirs])
  assert.equal(stored[0], raws[0])
  assert.equal(stored[1], raws[1])
  assert.equal('_w' in stored[0], false)
})

test('a deletion keeps the other records untouched', () => {
  const raws = [rawRecord({ feeling: 'x' }, 'a'), rawRecord({}, 'b')]
  const stored = save(raws, (memoirs) => memoirs.filter(({ id }) => id !== 'b'))
  assert.deepEqual(stored, [raws[0]])
  assert.equal(stored[0], raws[0])
})

test('editing the title keeps unknown, rejected and capped fields, and stamps the record', () => {
  const longNotes = 'n'.repeat(5000)
  const raw = rawRecord({
    feeling: 'a word from a later build',
    people: ['Ana', 'Ben'],
    dayDate: '2999-01-01', // rejected by this build: a future day
    accentColor: 'not a colour', // rejected
    musicTrack: { kind: 'link', url: 'ftp://example.com/x', name: 'x' }, // rejected
    notes: longNotes,
    sections: [{ ...createSampleMemoir().sections[0], mood: 'quiet' }, ...createSampleMemoir().sections.slice(1)],
  })
  const [item] = read([raw])
  assert.ok(item)
  assert.equal(item.memoir.dayDate, undefined)
  assert.equal(item.memoir.musicTrack, undefined)

  const [stored] = save([raw], ([memoir]) => [{ ...memoir, title: 'New title' }])
  assert.equal(stored.title, 'New title')
  assert.equal(stored.feeling, 'a word from a later build')
  assert.deepEqual(stored.people, ['Ana', 'Ben'])
  assert.equal(stored.dayDate, '2999-01-01')
  assert.equal(stored.accentColor, 'not a colour')
  assert.deepEqual(stored.musicTrack, raw.musicTrack)
  assert.equal(stored.notes, longNotes)
  assert.deepEqual(stored.sections, raw.sections)
  assert.deepEqual(stored._w, stamp())
  assert.deepEqual(without(stored, 'title', 'updatedAt', '_w'), without(raw, 'title', 'updatedAt'))
})

test('editing a field replaces only that field, and clearing one deletes it', () => {
  const raw = rawRecord({ dayDate: '2026-04-24', accentColor: '#112233', feeling: 'later' })
  const [edited] = save([raw], ([memoir]) => [{ ...memoir, notes: 'Changed', accentColor: undefined }])
  assert.equal(edited.notes, 'Changed')
  assert.equal('accentColor' in edited, false)
  assert.equal(edited.dayDate, '2026-04-24')
  assert.equal(edited.feeling, 'later')
  assert.deepEqual(without(edited, 'notes', 'accentColor', '_w'), without(raw, 'notes', 'accentColor'))
})

test('a stored value that parsed differently stays as stored unless that very field is edited', () => {
  // The accent colour is upper case on disk and lower case once parsed.
  const raw = rawRecord({ accentColor: '#ABCDEF' })
  const [kept] = save([raw], ([memoir]) => [{ ...memoir, title: 'T' }])
  assert.equal(kept.accentColor, '#ABCDEF')
  const [changed] = save([raw], ([memoir]) => [{ ...memoir, accentColor: '#112233' }])
  assert.equal(changed.accentColor, '#112233')
})

test('an edited section keeps its unknown keys; a changed asset does not inherit the old one', () => {
  const base = createSampleMemoir()
  const raw = rawRecord({
    assets: base.assets.map((asset) => ({ ...asset, exif: { iso: 100 }, name: `raw-${asset.name}` })),
    sections: base.sections.map((section) => ({ ...section, mood: 'quiet' })),
  })
  const [stored] = save([raw], ([memoir]) => [{
    ...memoir,
    sections: memoir.sections.map((section, index) => (index === 0 ? { ...section, caption: 'New caption' } : section)),
    assets: memoir.assets.map((asset, index) => {
      if (index === 1) return { ...asset, dataUrl: 'data:image/jpeg;base64,zzzz' }
      return index === 2 ? { ...asset, width: 77 } : asset
    }),
  }])
  const sections = stored.sections as Raw[]
  assert.equal(sections[0].caption, 'New caption')
  assert.equal(sections[0].mood, 'quiet')
  assert.equal(sections[1].mood, 'quiet')
  const assets = stored.assets as Raw[]
  assert.deepEqual(assets[0], (raw.assets as Raw[])[0])
  assert.equal('exif' in assets[1], false, 'a changed photo is a new asset')
  assert.equal(assets[1].dataUrl, 'data:image/jpeg;base64,zzzz')
  assert.equal(assets[2].width, 77)
  assert.deepEqual(assets[2].exif, { iso: 100 })
})

test('an unchanged music track keeps its unknown keys; a different one is written as is', () => {
  const track = { kind: 'link', name: 'Song', url: 'https://example.com/a', provider: 'web', cover: 'x.png' }
  const raw = rawRecord({ musicTrack: track })
  const [renamed] = save([raw], ([memoir]) => [{ ...memoir, musicTrack: { ...memoir.musicTrack!, name: 'Renamed' } }])
  assert.deepEqual(renamed.musicTrack, { ...track, name: 'Renamed' })
  const other = { kind: 'link', name: 'Other', url: 'https://example.com/b', provider: 'web' } as const
  const [swapped] = save([raw], ([memoir]) => [{ ...memoir, musicTrack: other }])
  assert.deepEqual(swapped.musicTrack, other)
})

test('repeated ids inside one memoir are not recursed into', () => {
  const base = createSampleMemoir()
  const sections = base.sections.map((section) => ({ ...section, id: 'same', mood: 'quiet' }))
  const raw = rawRecord({ sections })
  const [stored] = save([raw], ([memoir]) => [{
    ...memoir,
    sections: memoir.sections.map((section, index) => (index === 0 ? { ...section, caption: 'Edited' } : section)),
  }])
  for (const section of stored.sections as Raw[]) assert.equal('mood' in section, false)
  assert.equal((stored.sections as Raw[])[0].caption, 'Edited')
})

test('a duplicate-id library loses nothing, and each raw record is used once', () => {
  const first = rawRecord({ feeling: 'first' }, 'dup')
  const second = rawRecord({ feeling: 'second', title: 'Second' }, 'dup')
  const raws = [first, second, rawRecord({}, 'other')]
  const stored = save(raws, (memoirs) => [{ ...memoirs[0], title: 'Edited first' }, memoirs[1], memoirs[2]])
  assert.equal(stored[0].title, 'Edited first')
  assert.equal(stored[0].feeling, 'first')
  assert.equal(stored[1], second)
  assert.equal(stored[2], raws[2])

  // Two outputs with one id never share a raw record: the second one is written as is.
  const twice = save(raws.slice(0, 1), ([memoir]) => [{ ...memoir, title: 'One' }, { ...memoir, title: 'Two' }])
  assert.equal(twice[0].feeling, 'first')
  assert.equal('feeling' in twice[1], false)
})

test('replace mode writes a restored memoir as is, but still keeps untouched records', () => {
  const raws = [rawRecord({ feeling: 'later' }, 'a'), rawRecord({ feeling: 'later' }, 'b')]
  const stored = save(raws, (memoirs) => [{ ...memoirs[0], title: 'Restored' }, memoirs[1]], 'replace')
  assert.equal('feeling' in stored[0], false)
  assert.equal(stored[0].title, 'Restored')
  assert.equal(stored[1], raws[1])
})

test('a new memoir is written as the memoir and stamped', () => {
  const [stored] = save([], () => [createSampleMemoir()])
  assert.deepEqual(stored, { ...createSampleMemoir(), _w: stamp() })
})

test('an earlier stamp survives on a record that is carried, and is replaced on one that is edited', () => {
  const raws = [rawRecord({ _w: { build: 'old', fields: ['id'] } }, 'a'), rawRecord({ _w: { build: 'old', fields: ['id'] } }, 'b')]
  const stored = save(raws, (memoirs) => [memoirs[0], { ...memoirs[1], title: 'Edited' }])
  assert.deepEqual(stored[0]._w, { build: 'old', fields: ['id'] })
  assert.deepEqual(stored[1]._w, stamp())
})

test('what is written reads back as the edited memoir', () => {
  const raw = rawRecord({ feeling: 'later', sections: createSampleMemoir().sections.map((section) => ({ ...section, mood: 'x' })) })
  const [stored] = save([raw], ([memoir]) => [{ ...memoir, title: 'Round trip', summary: 'Changed' }])
  const back = readStoredRecord(stored)
  assert.equal(back?.memoir.title, 'Round trip')
  assert.equal(back?.memoir.summary, 'Changed')
  assert.deepEqual(back?.memoir.sections, createSampleMemoir().sections)
})

test('a repaired section assetId is stored repaired: moving the section keeps the photo it was showing', () => {
  const [one, two, three] = createSampleMemoir().sections
  const raw = rawRecord({ sections: [{ ...one, assetId: 'gone', mood: 'quiet' }, { ...two, assetId: 'asset-2' }, { ...three, assetId: 'asset-3' }] })
  const [item] = read([raw])
  assert.equal(item.memoir.sections[0].assetId, 'asset-1', 'the orphan id was repaired by position')

  const [stored] = save([raw], ([memoir]) => [{ ...memoir, sections: [memoir.sections[1], memoir.sections[0], memoir.sections[2]] }])
  const back = readStoredRecord(stored)
  assert.deepEqual(back?.memoir.sections.map(({ id, assetId }) => [id, assetId]), [
    [two.id, 'asset-2'],
    [one.id, 'asset-1'],
    [three.id, 'asset-3'],
  ])
  assert.equal((stored.sections as Raw[])[1].mood, 'quiet', 'unknown keys of the moved section still survive')
})

test('a repaired section assetId is stored against the edited photos when only the photos changed', () => {
  const [one, two, three] = createSampleMemoir().sections
  const raw = rawRecord({ sections: [{ ...one, assetId: 'gone' }, { ...two }, { ...three }] })
  const [stored] = save([raw], ([memoir]) => [{ ...memoir, assets: [memoir.assets[1], memoir.assets[0], memoir.assets[2]] }])
  const back = readStoredRecord(stored)
  assert.equal(back?.memoir.sections[0].assetId, 'asset-1')
  assert.equal(back?.memoir.assets[0].id, 'asset-2')
})

test('replace mode keeps the stored record when the replacement is the same memoir (a re-imported file)', () => {
  const raw = rawRecord({ feeling: 'later', people: ['Ana'], _w: { build: 'old', fields: ['id'] } })
  const [item] = read([raw])
  const reimported = parseMemoir(structuredClone(item.memoir))
  assert.ok(reimported)
  const [stored] = save([raw], () => [reimported], 'replace')
  assert.equal(stored, raw)
})

test('replace mode writes a different version of the memoir as is, with no fields carried over', () => {
  const raw = rawRecord({ feeling: 'later' })
  const [item] = read([raw])
  const newer = { ...item.memoir, title: 'Newer', updatedAt: '2027-01-01T00:00:00.000Z' }
  const [stored] = save([raw], () => [newer], 'replace')
  assert.deepEqual(stored, { ...newer, _w: stamp() })
})

test('replace mode: a same-content memoir cannot claim a record that another output already used', () => {
  const raw = rawRecord({ feeling: 'later' })
  const [item] = read([raw])
  const copy = structuredClone(item.memoir)
  const stored = toStoredRecords([item.memoir, copy], [item], 'replace')
  assert.equal(stored[0], raw)
  assert.deepEqual(stored[1], { ...copy, _w: stamp() })
})

test('the build id falls back to dev outside a Vite build', () => {
  assert.equal(BUILD, 'dev')
})

test('sealedRecordIds lists the ids of unreadable records that carry a seal and nothing else', () => {
  const ids = sealedRecordIds([
    rawRecord({ sealedUntil: '2031-01-01' }, 's1'),
    { id: 's2', sealed: { v: 1 } },
    { id: 'broken', title: 'x' },
    { sealedUntil: 'x' },
    'junk',
    null,
  ])
  assert.deepEqual([...ids].sort(), ['s1', 's2'])
})
