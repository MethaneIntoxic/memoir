import assert from 'node:assert/strict'
import test from 'node:test'
import {
  NO_DETAILS,
  dayDetails,
  detailsLine,
  hasDayDetails,
  namesText,
  ownWordsSize,
  sharedFileDetails,
} from './day-details.ts'
import { createSampleMemoir } from './test-fixtures.ts'
import type { Memoir } from './types.ts'

const TODAY = '2026-12-07'
const SEALED = '2999-01-01'

function make(overrides: Partial<Memoir> = {}): Memoir {
  return { ...createSampleMemoir(), id: 'm', ...overrides }
}

const FULL: Partial<Memoir> = { ownWords: 'The smell of the market.', feeling: 'good', people: ['Maya', 'Sam'], places: ['Lisbon'] }

/* ---------- reading the fields ---------- */

test('an open memoir gives its words, feeling, people and places, cleaned', () => {
  const details = dayDetails(make({ ...FULL, ownWords: '  The smell of the market.  ', people: [' Maya ', 'maya', 'Sam'] }), TODAY)
  assert.deepEqual(details, { ownWords: 'The smell of the market.', feeling: 'good', people: ['Maya', 'Sam'], places: ['Lisbon'] })
  assert.equal(hasDayDetails(details), true)
})

test('a memoir with none of the fields has no details, and nothing to draw', () => {
  const details = dayDetails(make(), TODAY)
  assert.deepEqual(details, NO_DETAILS)
  assert.equal(hasDayDetails(details), false)
  assert.equal(detailsLine(details), '')
})

test('values that are not usable count as empty', () => {
  const junk = make({ ownWords: '  \n ', feeling: 'ecstatic' as never, people: ['', '   ', 7 as never], places: [] })
  assert.deepEqual(dayDetails(junk, TODAY), NO_DETAILS)
  assert.equal(hasDayDetails(dayDetails(make({ ownWords: 5 as never, people: 'Maya' as never }), TODAY)), false)
})

test('each field alone is enough for there to be details', () => {
  assert.equal(hasDayDetails(dayDetails(make({ ownWords: 'Hi' }), TODAY)), true)
  assert.equal(hasDayDetails(dayDetails(make({ feeling: 'low' }), TODAY)), true)
  assert.equal(hasDayDetails(dayDetails(make({ people: ['Maya'] }), TODAY)), true)
  assert.equal(hasDayDetails(dayDetails(make({ places: ['Lisbon'] }), TODAY)), true)
})

/* ---------- sealed ---------- */

test('a sealed memoir has no details at all, however much it holds', () => {
  const sealed = make({ ...FULL, sealedUntil: SEALED })
  assert.deepEqual(dayDetails(sealed, TODAY), NO_DETAILS)
  assert.equal(hasDayDetails(dayDetails(sealed, TODAY)), false)
  assert.equal(detailsLine(dayDetails(sealed, TODAY)), '')
  // Not a word of it is in what comes back.
  assert.equal(JSON.stringify(dayDetails(sealed, TODAY)).includes('market'), false)
  assert.equal(JSON.stringify(dayDetails(sealed, TODAY)).includes('Maya'), false)
})

test('the details come back on the day the seal opens, and not the day before', () => {
  const sealed = make({ ...FULL, sealedUntil: '2026-12-08' })
  assert.equal(hasDayDetails(dayDetails(sealed, TODAY)), false)
  assert.equal(dayDetails(sealed, '2026-12-08').ownWords, 'The smell of the market.')
  assert.deepEqual(dayDetails(sealed, '2026-12-08').people, ['Maya', 'Sam'])
})

test('a memoir that carries an unreadable seal day is still read as open (the seal needs a real day)', () => {
  assert.equal(dayDetails(make({ ...FULL, sealedUntil: 'someday' as never }), TODAY).ownWords, 'The smell of the market.')
})

/* ---------- names ---------- */

test('namesText names up to the limit, and counts the rest', () => {
  assert.equal(namesText([]), '')
  assert.equal(namesText(['Mum']), 'Mum')
  assert.equal(namesText(['Mum', 'Sam', 'Jo']), 'Mum, Sam, Jo')
  // One over the limit is named: "and 1 more" says less than the name.
  assert.equal(namesText(['Mum', 'Sam', 'Jo', 'Al']), 'Mum, Sam, Jo, Al')
  assert.equal(namesText(['Mum', 'Sam', 'Jo', 'Al', 'Bo']), 'Mum, Sam, Jo and 2 more')
  const twenty = Array.from({ length: 20 }, (_, index) => `Person ${index + 1}`)
  assert.equal(namesText(twenty), 'Person 1, Person 2, Person 3 and 17 more')
  assert.equal(namesText(twenty, 1), 'Person 1 and 19 more')
})

test('the line says how the day felt, who was there and where, in the Reader’s words', () => {
  assert.equal(detailsLine(dayDetails(make(FULL), TODAY)), 'Felt good · With Maya, Sam · In Lisbon')
  assert.equal(detailsLine(dayDetails(make({ feeling: 'rough' }), TODAY)), 'Felt rough')
  assert.equal(detailsLine(dayDetails(make({ people: ['Maya'] }), TODAY)), 'With Maya')
  assert.equal(detailsLine(dayDetails(make({ places: ['Lisbon'] }), TODAY)), 'In Lisbon')
  assert.equal(detailsLine(dayDetails(make({ ownWords: 'Only words' }), TODAY)), '')
})

test('no part of the line is empty or doubled when a field is missing', () => {
  for (const overrides of [{ feeling: 'good' }, { people: ['Maya'] }, { places: ['Lisbon'] }, { feeling: 'good', places: ['Lisbon'] }, FULL] as Partial<Memoir>[]) {
    const line = detailsLine(dayDetails(make(overrides), TODAY))
    assert.doesNotMatch(line, /^ ·|· ?$|· ·|^\s|\s$| {2}/, line)
    assert.doesNotMatch(line, /With\s*(·|$)|In\s*(·|$)|Felt\s*(·|$)/, line)
  }
})

test('many people stay one short line', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person number ${index + 1}`)
  const line = detailsLine(dayDetails(make({ people, feeling: 'great' }), TODAY))
  assert.equal(line, 'Felt great · With Person number 1, Person number 2, Person number 3 and 17 more')
  assert.ok(line.length < 100)
})

test('the line follows the copy rules: sentence case, no exclamation marks, no banned words', async () => {
  const { assertPlainCopy } = await import('../test-support/copy-rules.ts')
  for (const feeling of ['great', 'good', 'okay', 'low', 'rough'] as const) {
    assertPlainCopy(detailsLine(dayDetails(make({ feeling, people: ['Mum', 'Sam', 'Jo', 'Al', 'Bo'], places: ['Tokyo'] }), TODAY)))
  }
})

/* ---------- the card's text size ---------- */

test('longer own words are set smaller, so the card does not have to scroll', () => {
  assert.equal(ownWordsSize('x'.repeat(90)), 'is-short')
  assert.equal(ownWordsSize('x'.repeat(91)), 'is-medium')
  assert.equal(ownWordsSize('x'.repeat(180)), 'is-medium')
  assert.equal(ownWordsSize('x'.repeat(181)), 'is-long')
  assert.equal(ownWordsSize('x'.repeat(280)), 'is-long')
})

/* ---------- the files leave out the people ---------- */

test('the details for a shared file keep the words, feeling and places, and drop the people', () => {
  const shared = sharedFileDetails(make(FULL), TODAY)
  assert.deepEqual(shared, { ownWords: 'The smell of the market.', feeling: 'good', people: [], places: ['Lisbon'] })
  assert.equal(detailsLine(shared), 'Felt good · In Lisbon')
  // The screen's details still have them.
  assert.deepEqual(dayDetails(make(FULL), TODAY).people, ['Maya', 'Sam'])
  assert.equal(detailsLine(dayDetails(make(FULL), TODAY)), 'Felt good · With Maya, Sam · In Lisbon')
})

test('no name and no count of people is in a shared file\u2019s line, however many people there are', () => {
  const people = Array.from({ length: 20 }, (_, index) => `Person${index + 1}`)
  const shared = sharedFileDetails(make({ ...FULL, people }), TODAY)
  const line = detailsLine(shared)
  assert.equal(line, 'Felt good · In Lisbon')
  assert.deepEqual(shared.people, [])
  assert.doesNotMatch(JSON.stringify(shared) + line, /Person|With|more/)
})

test('a memoir whose only field is people has nothing to put in a shared file', () => {
  const shared = sharedFileDetails(make({ people: ['Maya', 'Sam'] }), TODAY)
  assert.equal(hasDayDetails(shared), false)
  assert.equal(detailsLine(shared), '')
  assert.equal(hasDayDetails(dayDetails(make({ people: ['Maya', 'Sam'] }), TODAY)), true)
})

test('a sealed memoir still has nothing in a shared file', () => {
  assert.deepEqual(sharedFileDetails(make({ ...FULL, sealedUntil: SEALED }), TODAY), NO_DETAILS)
})
