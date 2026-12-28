import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeDay } from '../../../packages/memoir-core/index.mjs'
import {
  BUILD,
  carryStoredItems,
  describeUnreadableRecord,
  KNOWN_MEMOIR_FIELDS,
  NOTICE_MEMOIR_ID,
  readStoredRecord,
  sealedRecordIds,
  SEAL_AWARE,
  splitStoredRecords,
  toStorableMemoirs,
  toStoredRecords,
  unwrapStoredRecord,
} from './stored-records.ts'
import { openedCapsuleDay } from './capsule.ts'
import { updateMemoirSealedUntil } from './document.ts'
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

test('KNOWN_MEMOIR_FIELDS lists exactly the top-level fields of a fully populated memoir', () => {
  const full = parseMemoir({
    ...createSampleMemoir(),
    dayDate: '2026-04-24',
    feeling: 'good',
    sealedUntil: '2031-01-01',
    capsuleOpenedOn: '2026-01-01',
    people: ['Mum'],
    places: ['Tokyo'],
    ownWords: 'A line of my own.',
    trip: 'Japan 2026',
    accentColor: '#112233',
    musicTrack: { kind: 'link', name: 'Song', url: 'https://example.com/a', provider: 'web' },
    voiceNote: { dataUrl: 'data:audio/webm;base64,AAAA', seconds: 3, recordedAt: '2026-04-24T10:00:00.000Z' },
  })
  assert.ok(full)
  assert.deepEqual([...KNOWN_MEMOIR_FIELDS].sort(), Object.keys(full).sort())
})

const DAY = '2031-01-01'

/** The sealed envelope of docs/19 3.10 around a stored record. */
function envelopeOf(body: Raw): Raw {
  return { id: body.id, createdAt: body.createdAt, updatedAt: body.updatedAt, sealedUntil: body.sealedUntil, sealed: { v: 1, memoir: body } }
}

function sealedRaw(extra: Raw = {}, id = 'sealed-1'): Raw {
  return envelopeOf(rawRecord({ sealedUntil: DAY, ...extra }, id))
}

test('this is the seal-aware form', () => {
  assert.equal(SEAL_AWARE, true)
})

test('the step 2 form, as an older build runs it: a record with a sealed or sealedUntil key is unreadable (S1)', () => {
  for (const extra of [
    { sealedUntil: DAY },
    { sealedUntil: 'a value from the future' },
    { sealedUntil: null },
    { sealed: { v: 1, memoir: {} } },
    { sealed: null },
  ]) {
    assert.ok(parseMemoir(rawRecord(extra)), 'the plain parser would show this memoir')
    assert.equal(readStoredRecord(rawRecord(extra), false), null)
  }
  assert.ok(readStoredRecord(rawRecord(), false))
  // A sealed envelope, as this build writes it, is unreadable to it and to every build before it.
  const envelope = sealedRaw()
  assert.equal(readStoredRecord(envelope, false), null)
  assert.equal(parseMemoir(envelope), null)
  assert.deepEqual(describeUnreadableRecord(envelope, false), { id: 'sealed-1', title: null })
})

test('seal-aware read: a plain record with a real seal day is readable, one with a seal it cannot read is not', () => {
  const sealed = readStoredRecord(rawRecord({ sealedUntil: DAY }))
  assert.equal(sealed?.memoir.sealedUntil, DAY)
  for (const value of ['a value from the future', null, '', 5, '2031-02-30', '12345-01-01']) {
    assert.ok(parseMemoir(rawRecord({ sealedUntil: value })), 'the plain parser would show it, unsealed')
    assert.equal(readStoredRecord(rawRecord({ sealedUntil: value })), null, String(value))
  }
  // An explicit undefined is a key this build cannot interpret too: nothing it writes has one.
  assert.equal(readStoredRecord(rawRecord({ sealedUntil: undefined })), null)
})

test('seal-aware read: an envelope is read unwrapped, and only when it validates', () => {
  const envelope = sealedRaw({ feeling: 'good' })
  const read1 = readStoredRecord(envelope)
  assert.ok(read1)
  assert.equal(read1.raw, envelope)
  assert.deepEqual(read1.memoir, parseMemoir((envelope.sealed as Raw).memoir))
  assert.equal(read1.memoir.sealedUntil, DAY)
  assert.equal(read1.memoir.feeling, 'good')

  const inner = (envelope.sealed as { memoir: Raw }).memoir
  const bad: Record<string, Raw> = {
    'a newer envelope format': { ...envelope, sealed: { v: 2, memoir: inner } },
    'no version': { ...envelope, sealed: { memoir: inner } },
    'no memoir': { ...envelope, sealed: { v: 1 } },
    'a memoir that is not a memoir': { ...envelope, sealed: { v: 1, memoir: { title: 'x' } } },
    'sealed is not an object': { ...envelope, sealed: 'x' },
    'another id': { ...envelope, id: 'other' },
    'another createdAt': { ...envelope, createdAt: '2020-01-01T00:00:00.000Z' },
    'another updatedAt': { ...envelope, updatedAt: '2020-01-01T00:00:00.000Z' },
    'another seal day': { ...envelope, sealedUntil: '2040-01-01' },
    'no seal day outside': without(envelope, 'sealedUntil'),
    'no seal day inside': { ...envelope, sealed: { v: 1, memoir: without(inner, 'sealedUntil') } },
    // An outer record an older build would show on its own is never an envelope.
    'an outer record that is a memoir': { ...rawRecord({}, 'sealed-1'), ...envelope },
  }
  for (const [name, record] of Object.entries(bad)) assert.equal(readStoredRecord(record), null, name)
})

test('an unreadable record that carries a seal never shows its title; it is named by its seal while the day is ahead', () => {
  const future = rawRecord({ title: 'Secret title', sealedUntil: '2999-01-01' }, 'sealed-1')
  const past = rawRecord({ title: 'Secret title', sealedUntil: '2000-01-01', assets: 'broken' }, 'sealed-2')
  const named = [describeUnreadableRecord(sealedRaw({ sealedUntil: '2999-01-01' })), describeUnreadableRecord({ ...future, assets: 'broken' })]
  for (const { id, title } of named) {
    assert.equal(id, 'sealed-1')
    assert.match(title ?? '', /^Sealed until .*2999/)
    assert.equal((title ?? '').includes('Secret'), false)
  }
  assert.deepEqual(describeUnreadableRecord(past), { id: 'sealed-2', title: null })
  assert.deepEqual(describeUnreadableRecord({ id: 'x', title: 'Visible' }), { id: 'x', title: 'Visible' })
  assert.deepEqual(describeUnreadableRecord({ ...future, sealedUntil: 'x' }), { id: 'sealed-1', title: null })
  // As an older build names it: not at all.
  assert.deepEqual(describeUnreadableRecord(future, false), { id: 'sealed-1', title: null })
})

test('a sealed envelope is kept verbatim through any save, and the plain records around it are saved', () => {
  const sealed = sealedRaw({ title: 'Secret title' })
  const plain = rawRecord({}, 'plain-1')
  const { items, unreadable } = splitStoredRecords([sealed, plain], false)
  assert.equal(items.length, 1)
  assert.deepEqual(unreadable, [sealed])
  const stored = [...toStoredRecords(items.map(({ memoir }) => ({ ...memoir, title: 'Edited' })), items, 'edit', false), ...unreadable]
  assert.equal(stored[1], sealed)
})

test('the readable and unreadable sets are exactly the plain parser, apart from the seal rules (corpus)', () => {
  let seed = 12345
  const random = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296
    return seed / 4294967296
  }
  const pick = <T,>(list: T[]): T => list[Math.floor(random() * list.length)]
  const fields = [...KNOWN_MEMOIR_FIELDS, 'sealed', 'sealedUntil', 'feeling', '_w', 'people']
  const values: unknown[] = [null, 0, 1, '', 'x', 'noir-journal', 'romantic', [], {}, [{}], '2031-01-01', '#abcdef', true, { kind: 'link', url: 'https://example.com' }]

  const counts = { plain: 0, sealedPlain: 0, failedClosed: 0, envelope: 0, badEnvelope: 0 }
  for (let index = 0; index < 4000; index += 1) {
    let record: unknown = random() < 0.03 ? pick([null, 'junk', 7, [], undefined]) : rawRecord()
    if (typeof record === 'object' && record !== null && !Array.isArray(record)) {
      const fresh = record as Raw
      if (random() < 0.3) fresh.sealedUntil = pick(['2031-01-01', '2031-01-01', '2999-12-31', 'x'])
      for (let change = Math.floor(random() * 4); change > 0; change -= 1) {
        const field = pick(fields)
        if (random() < 0.4) delete fresh[field]
        else fresh[field] = pick(values)
      }
      // Some records are wrapped in an envelope, a few of them damaged.
      if (random() < 0.25 && parseMemoir(fresh) && typeof fresh.sealedUntil === 'string' && !('sealed' in fresh)) {
        record = envelopeOf(fresh)
        if (random() < 0.3) record = { ...(record as Raw), id: 'another' }
      }
    }

    const result = readStoredRecord(record)
    const object = typeof record === 'object' && record !== null && !Array.isArray(record) ? (record as Raw) : null
    if (object && 'sealed' in object) {
      const inner = parseMemoir((object.sealed as Raw | null)?.memoir)
      const valid = inner !== null && object.id === inner.id && object.createdAt === inner.createdAt
        && object.updatedAt === inner.updatedAt && inner.sealedUntil !== undefined && object.sealedUntil === inner.sealedUntil
        && parseMemoir(object) === null && (object.sealed as Raw).v === 1
      assert.equal(result !== null, valid)
      if (valid) {
        counts.envelope += 1
        assert.deepEqual(result?.memoir, inner)
      } else counts.badEnvelope += 1
      continue
    }
    const plain = parseMemoir(record)
    const unreadableSeal = object !== null && 'sealedUntil' in object && normalizeDay(object.sealedUntil) === null
    if (plain && !unreadableSeal) {
      counts.plain += 1
      if (object && 'sealedUntil' in object) counts.sealedPlain += 1
      assert.deepEqual(result?.memoir, plain)
      assert.equal(result?.raw, record)
    } else {
      if (plain) counts.failedClosed += 1
      assert.equal(result, null)
    }
    // The step 2 form is the same, except that every seal key fails closed.
    const older = readStoredRecord(record, false)
    assert.equal(older !== null, plain !== null && !(object && ('sealed' in object || 'sealedUntil' in object)))
  }
  assert.ok(counts.plain > 500 && counts.sealedPlain > 20 && counts.failedClosed > 100 && counts.envelope > 20 && counts.badEnvelope > 10, JSON.stringify(counts))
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

/* ---------- S2: sealing, opening, the plain-to-envelope upgrade ---------- */

test('sealing writes the envelope: five keys outside, the pass-through memoir and its stamp inside', () => {
  const raw = rawRecord({ feeling: 'a word from a later build', future: { a: [1] } })
  const [stored] = save([raw], ([memoir]) => [{ ...memoir, sealedUntil: DAY, updatedAt: '2027-01-01T00:00:00.000Z' }])

  assert.deepEqual(Object.keys(stored).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  assert.equal(stored.sealedUntil, DAY)
  assert.equal(stored.updatedAt, '2027-01-01T00:00:00.000Z')
  const inner = (stored.sealed as { v: number; memoir: Raw }).memoir
  assert.equal((stored.sealed as { v: number }).v, 1)
  assert.equal(inner.sealedUntil, DAY)
  assert.equal(inner.feeling, 'a word from a later build')
  assert.deepEqual(inner.future, { a: [1] })
  assert.deepEqual(inner._w, stamp())
  assert.equal('_w' in stored, false)
  // It reads back as the sealed memoir, and no build that does not know the seal can read it.
  assert.equal(readStoredRecord(stored)?.memoir.sealedUntil, DAY)
  assert.equal(parseMemoir(stored), null)
  assert.equal(readStoredRecord(stored, false), null)
  assert.equal(unwrapStoredRecord(stored), inner)
})

test('editing a sealed memoir keeps it sealed, keeps what it did not change, and edits inside the envelope', () => {
  const envelope = { ...sealedRaw({ feeling: 'a word from a later build' }), outerFuture: 'kept' }
  const [stored] = save([envelope], ([memoir]) => [{ ...memoir, title: 'New title', updatedAt: '2027-01-01T00:00:00.000Z' }])

  assert.equal(stored.outerFuture, 'kept')
  assert.equal(stored.updatedAt, '2027-01-01T00:00:00.000Z')
  assert.equal(stored.sealedUntil, DAY)
  const inner = (stored.sealed as { memoir: Raw }).memoir
  assert.equal(inner.title, 'New title')
  assert.equal(inner.updatedAt, '2027-01-01T00:00:00.000Z')
  assert.equal(inner.feeling, 'a word from a later build')
  assert.deepEqual(inner._w, stamp())
  assert.equal(readStoredRecord(stored)?.memoir.title, 'New title')
})

test('changing the seal day writes the new day outside and inside', () => {
  const [stored] = save([sealedRaw()], ([memoir]) => [{ ...memoir, sealedUntil: '2040-06-01' }])
  assert.equal(stored.sealedUntil, '2040-06-01')
  assert.equal(((stored.sealed as { memoir: Raw }).memoir).sealedUntil, '2040-06-01')
  assert.ok(readStoredRecord(stored))
})

test('opening early writes the plain record, with what the envelope held, and no seal at all', () => {
  const envelope = sealedRaw({ feeling: 'a word from a later build', people: ['Ana'] })
  const [stored] = save([envelope], ([memoir]) => {
    const { sealedUntil, ...rest } = memoir
    void sealedUntil
    return [rest]
  })

  assert.equal('sealed' in stored, false)
  assert.equal('sealedUntil' in stored, false)
  assert.equal(stored.feeling, 'a word from a later build')
  assert.deepEqual(stored.people, ['Ana'])
  assert.deepEqual(stored._w, stamp())
  assert.ok(parseMemoir(stored), 'a plain record every build can read')
  assert.equal(readStoredRecord(stored)?.memoir.sealedUntil, undefined)
})

test('a new, restored or imported memoir with a seal is wrapped, and one without a seal is written plain', () => {
  const sealed = { ...createSampleMemoir(), id: 'new', sealedUntil: DAY }
  for (const mode of ['edit', 'replace'] as const) {
    const [stored] = save([], () => [sealed], mode)
    assert.deepEqual(Object.keys(stored).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
    assert.deepEqual((stored.sealed as { memoir: Raw }).memoir, { ...sealed, _w: stamp() })
  }
  // A replacement of a stored record by a sealed memoir is wrapped as is, with nothing carried over.
  const [replaced] = save([rawRecord({ feeling: 'later' }, 'a')], ([memoir]) => [{ ...memoir, sealedUntil: DAY, updatedAt: '2027-01-01T00:00:00.000Z' }], 'replace')
  assert.equal('feeling' in (replaced.sealed as { memoir: Raw }).memoir, false)
  const [plain] = save([], () => [createSampleMemoir()])
  assert.equal('sealed' in plain, false)
})

test('a seal this build cannot read is never written, and a sealed memoir is never written as a plain record with a seal date', () => {
  const [stored] = save([], () => [{ ...createSampleMemoir(), sealedUntil: 'not a day' as string }])
  assert.equal('sealedUntil' in stored, false)
  assert.equal('sealed' in stored, false)
  const [cleared] = save([], () => [{ ...createSampleMemoir(), sealedUntil: undefined }])
  assert.equal('sealedUntil' in cleared, false)

  // However a memoir is saved, a record with a top-level seal date is always an envelope.
  const raws = [rawRecord({ sealedUntil: DAY }, 'a'), sealedRaw({}, 'b'), rawRecord({}, 'c')]
  for (const edit of [
    (memoirs: Memoir[]) => [...memoirs],
    (memoirs: Memoir[]) => memoirs.map((memoir) => ({ ...memoir, title: 'T' })),
    (memoirs: Memoir[]) => memoirs.map((memoir) => ({ ...memoir, sealedUntil: DAY })),
    (memoirs: Memoir[]) => memoirs.map((memoir) => ({ ...memoir, sealedUntil: undefined })),
    (memoirs: Memoir[]) => memoirs.slice(1),
  ]) {
    for (const mode of ['edit', 'replace'] as const) {
      for (const record of save(raws, edit, mode)) {
        if ('sealedUntil' in record) {
          assert.ok('sealed' in record)
          assert.ok(readStoredRecord(record), 'and it validates')
        }
      }
    }
  }
})

test('an untouched plain record with a valid seal day is upgraded to the envelope whenever the array is written', () => {
  const plain = rawRecord({ sealedUntil: DAY, feeling: 'later', _w: { build: 'old', fields: ['id'] } }, 'sealed-plain')
  const other = rawRecord({}, 'other')
  const envelope = sealedRaw({}, 'already')
  const raws = [plain, other, envelope]

  // Any write: deleting another memoir, editing another one, a restore that changes nothing here.
  for (const stored of [
    save(raws, (memoirs) => memoirs.filter(({ id }) => id !== 'other')),
    save(raws, (memoirs) => memoirs.map((memoir) => (memoir.id === 'other' ? { ...memoir, title: 'T' } : memoir))),
    save(raws, (memoirs) => [...memoirs], 'replace'),
  ]) {
    const upgraded = stored.find(({ id }) => id === 'sealed-plain')!
    assert.deepEqual(Object.keys(upgraded).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
    assert.deepEqual((upgraded.sealed as { memoir: Raw }).memoir, plain, 'its content is unchanged, stamp and all')
    assert.equal(stored.find(({ id }) => id === 'already'), envelope, 'an envelope is carried as it is')
  }
  assert.equal(save(raws, (memoirs) => [...memoirs])[1], other)
})

test('an older build that saves around an envelope leaves it exactly as it was (step 2 form)', () => {
  const sealed = [sealedRaw({}, 's1'), sealedRaw({ sealedUntil: '2999-01-01' }, 's2')]
  const raws = [...sealed, rawRecord({}, 'plain')]
  const { items, unreadable } = splitStoredRecords(raws, false)
  assert.deepEqual(items.map(({ memoir }) => memoir.id), ['plain'])
  const written = [...toStoredRecords(items.map(({ memoir }) => ({ ...memoir, title: 'Edited by an older build' })), items, 'edit', false), ...unreadable]
  assert.equal(written[1], sealed[0])
  assert.equal(written[2], sealed[1])
  // And what it wrote is read by this build in full.
  assert.deepEqual(splitStoredRecords(written).items.map(({ memoir }) => memoir.id).sort(), ['plain', 's1', 's2'])
})

test('toStorableMemoirs wraps sealed memoirs and leaves the rest alone', () => {
  const plain = createSampleMemoir()
  const sealed = { ...createSampleMemoir(), id: 's', sealedUntil: DAY }
  const [first, second] = toStorableMemoirs([plain, sealed]) as Raw[]
  assert.equal(first, plain)
  assert.deepEqual(Object.keys(second).sort(), ['createdAt', 'id', 'sealed', 'sealedUntil', 'updatedAt'])
  assert.deepEqual((second.sealed as { memoir: Raw }).memoir, sealed)
  assert.equal(toStorableMemoirs([sealed], false)[0], sealed)
})

/* ---------- people and places merge, and hidden names survive ---------- */

test('editing the names merges them, and names the reader hid stay after the visible ones', () => {
  const many = Array.from({ length: 25 }, (_, index) => `Person ${String(index + 1).padStart(2, '0')}`)
  const raw = rawRecord({ people: [...many, 7, '   '] })
  const [item] = read([raw])
  assert.equal(item.memoir.people?.length, 20)

  const [added] = save([raw], ([memoir]) => [{ ...memoir, people: memoir.people!.slice(0, 19) }])
  const names = added.people as unknown[]
  assert.deepEqual(names.slice(0, 19), many.slice(0, 19))
  // Everything past the cap, and the entries that are not names, are kept verbatim after them.
  assert.deepEqual(names.slice(19), [...many.slice(20), 7, '   '])
  assert.equal(names.includes(many[19]), false, 'the visible name the person removed is gone')

  const [cleared] = save([raw], ([memoir]) => [{ ...memoir, people: undefined }])
  assert.deepEqual(cleared.people, [...many.slice(20), 7, '   '])
  const [none] = save([rawRecord({ people: ['Ana'] })], ([memoir]) => [{ ...memoir, people: undefined }])
  assert.equal('people' in none, false)
})

test('a name whose text was cut keeps its full stored text while it stays, and goes when the person removes it', () => {
  const long = `${'x'.repeat(80)}`
  const raw = rawRecord({ places: ['Tokyo', long] })
  const [item] = read([raw])
  assert.equal(item.memoir.places?.[1].length, 60)

  const [kept] = save([raw], ([memoir]) => [{ ...memoir, places: [...memoir.places!, 'Oslo'] }])
  assert.deepEqual(kept.places, ['Tokyo', long, 'Oslo'])
  const [renamed] = save([raw], ([memoir]) => [{ ...memoir, places: ['Tokyo', 'x'.repeat(59)] }])
  assert.deepEqual(renamed.places, ['Tokyo', 'x'.repeat(59)])
  const [removed] = save([raw], ([memoir]) => [{ ...memoir, places: ['Tokyo'] }])
  assert.deepEqual(removed.places, ['Tokyo'])
})

test('a name list that is edited merges with what is stored, name by name', () => {
  const raw = rawRecord({ people: ['Ana', 'Ben'] })
  const [item] = read([raw])
  // The edit was made on a copy that has since been saved elsewhere with another name added: the memoir
  // the edit started from still has two names, while the stored record has three.
  const stored = { ...raw, people: ['Ana', 'Ben', 'Cy'] }
  const edited = { ...item.memoir, people: ['Ana', 'Dee'] }
  const [merged] = toStoredRecords([edited], [{ memoir: item.memoir, raw: stored }], 'edit') as Raw[]
  assert.deepEqual(merged.people, ['Ana', 'Cy', 'Dee'])
})

test('the notice memoir id is reserved', () => {
  assert.equal(typeof NOTICE_MEMOIR_ID, 'string')
  assert.ok(NOTICE_MEMOIR_ID.length > 0)
  assert.equal(createSampleMemoir().id === NOTICE_MEMOIR_ID, false)
})

/* ---------- a seal whose day has come is written plain, with capsuleOpenedOn ---------- */

const AFTER = '2032-01-01' // the writer's today, after DAY

function expectOpened(record: Raw, day = DAY) {
  assert.equal('sealed' in record, false)
  assert.equal('sealedUntil' in record, false)
  assert.equal(record.capsuleOpenedOn, day)
  assert.ok(parseMemoir(record), 'every build can read it')
  assert.ok(readStoredRecord(record, false), 'so can the step 2 form, which has no seal support')
  assert.equal(readStoredRecord(record)?.memoir.capsuleOpenedOn, day)
}

test('once the seal day has come, an edit of the record stores it plain with capsuleOpenedOn; a write that only carries it does not', () => {
  const envelope = sealedRaw({ feeling: 'a word from a later build', future: 1 })
  const plainPast = rawRecord({ sealedUntil: DAY, future: 2 }, 'plain-past')
  const items = read([envelope, plainPast, rawRecord({}, 'other')])
  const memoirs = items.map(({ memoir }) => memoir)

  // Carried untouched, even long past its day (a clock that is wrong must not open it): the envelope is
  // written back as it was, and a plain record with a seal becomes an envelope with the same content.
  for (const mode of ['edit', 'replace'] as const) {
    const carried = toStoredRecords([...memoirs], items, mode, true, AFTER) as Raw[]
    assert.equal(carried[0], envelope)
    assert.ok('sealed' in carried[1] && !('capsuleOpenedOn' in carried[1]))
    assert.equal(readStoredRecord(carried[1])?.memoir.sealedUntil, DAY)
    assert.equal(carried[2], items[2].raw)
  }

  // Edited: the same, and the edit is stamped.
  const edited = toStoredRecords(memoirs.map((memoir) => ({ ...memoir, title: 'Edited' })), items, 'edit', true, AFTER) as Raw[]
  expectOpened(edited[0])
  expectOpened(edited[1])
  assert.equal(edited[0].title, 'Edited')
  assert.equal(edited[0].future, 1)
  assert.deepEqual(edited[0]._w, stamp())

  // The day itself counts as passed for an edit; the day before does not.
  const editedOne = (today: string) => toStoredRecords(memoirs.map((memoir) => ({ ...memoir, title: 'Edited' })), items, 'edit', true, today) as Raw[]
  expectOpened(editedOne(DAY)[0])
  assert.ok('sealed' in editedOne('2030-12-31')[0])

  // A replacement (a restore) writes the seal as it came, whatever the day.
  const replaced = toStoredRecords(memoirs.map((memoir) => ({ ...memoir, title: 'Edited' })), items, 'replace', true, AFTER) as Raw[]
  assert.ok('sealed' in replaced[0] && !('capsuleOpenedOn' in replaced[0]))
  assert.ok('sealed' in replaced[1])
})

test('a new memoir saved on or after its seal day is written plain; a restored or fresh one keeps its envelope', () => {
  const memoir = { ...createSampleMemoir(), id: 'late', sealedUntil: DAY }
  const [saved] = toStoredRecords([memoir], read([]), 'edit', true, AFTER) as Raw[]
  expectOpened(saved)
  const [restored] = toStoredRecords([memoir], read([]), 'replace', true, AFTER) as Raw[]
  assert.ok('sealed' in restored && !('capsuleOpenedOn' in restored))
  const [storable] = toStorableMemoirs([memoir], true) as Raw[]
  assert.ok('sealed' in storable)
  // A capsule opened earlier keeps the day it opened on.
  const [again] = toStoredRecords([{ ...memoir, capsuleOpenedOn: '2031-03-03' }], [], 'edit', true, AFTER) as Raw[]
  assert.equal(again.capsuleOpenedOn, '2031-03-03')
})

test('opening early records today and writes plain; sealing again forgets the day it opened', () => {
  const sealed = parseMemoir(createSampleMemoir())!
  const open = updateMemoirSealedUntil({ ...sealed, sealedUntil: '2999-01-01' }, null, new Date(2026, 11, 7))
  assert.equal('sealedUntil' in open, false)
  assert.equal(open.capsuleOpenedOn, '2026-12-07')
  const [stored] = save([envelopeOf(rawRecord({ sealedUntil: '2999-01-01' }, sealed.id))], ([memoir]) => [{ ...open, id: memoir.id }])
  assert.equal('sealed' in stored, false)
  assert.equal(stored.capsuleOpenedOn, '2026-12-07')

  const again = updateMemoirSealedUntil(open, '2999-06-01', new Date(2026, 11, 7))
  assert.equal(again.sealedUntil, '2999-06-01')
  assert.equal('capsuleOpenedOn' in again, false)
  // A seal whose day came but was never written plain opens on that day, not today.
  const lapsed = updateMemoirSealedUntil({ ...sealed, sealedUntil: '2000-01-01' }, null, new Date(2026, 11, 7))
  assert.equal(lapsed.capsuleOpenedOn, '2000-01-01')
})

test('the UI reads a past capsule from either field', () => {
  const base = parseMemoir(createSampleMemoir())!
  assert.equal(openedCapsuleDay({ ...base, sealedUntil: '2000-01-01' }, '2026-12-07'), '2000-01-01')
  assert.equal(openedCapsuleDay({ ...base, capsuleOpenedOn: '2026-05-05' }, '2026-12-07'), '2026-05-05')
  assert.equal(openedCapsuleDay({ ...base, sealedUntil: '2999-01-01' }, '2026-12-07'), '')
  assert.equal(openedCapsuleDay(base, '2026-12-07'), '')
  assert.equal(openedCapsuleDay(null), '')
})

test('a fallback copied into the library is carried through the same rules (carryStoredItems)', () => {
  const sealedPlain = rawRecord({ sealedUntil: DAY }, 'a')
  const broken = rawRecord({ sealedUntil: DAY, assets: 'broken' }, 'broken')
  const source = [sealedPlain, broken, rawRecord({}, 'c')]
  const { items } = splitStoredRecords(source)
  const [first, second, third] = carryStoredItems(source, items, true) as Raw[]
  assert.ok('sealed' in first)
  assert.equal(readStoredRecord(first)?.memoir.sealedUntil, DAY, 'a seal day that has come stays a seal')
  assert.equal(second, broken, 'an unreadable record stays verbatim')
  assert.equal(third, source[2])
})

test('a voice note keeps what a later build put in it, and one this build rejects survives an edit of something else', () => {
  const voiceNote = { dataUrl: 'data:audio/webm;base64,AAAA', seconds: 4, recordedAt: '2026-04-24T10:00:00.000Z', later: 'kept' }
  const [edited] = save([rawRecord({ voiceNote })], ([memoir]) => [{ ...memoir, title: 'New title' }])
  assert.deepEqual(edited.voiceNote, voiceNote)

  const long = { ...voiceNote, seconds: 4000 }
  const [kept] = save([rawRecord({ voiceNote: long })], ([memoir]) => [{ ...memoir, title: 'New title' }])
  assert.deepEqual(kept.voiceNote, long)

  const [removed] = save([rawRecord({ voiceNote })], ([memoir]) => {
    const { voiceNote: gone, ...rest } = memoir
    assert.ok(gone)
    return [rest]
  })
  assert.equal('voiceNote' in removed, false)
})
