import assert from 'node:assert/strict'

/*
 * The wording rules the repo has, as one check for every copy test (docs 16, "Rules that keep it from looking generic", 4 and 5; and the
 * rules of docs/19 section 7 that a test can see). A line that breaks one fails with the line in the message.
 *
 *  - Plain words: sentence case, no exclamation marks, and none of the words docs 16 bans.
 *  - Nothing says "archive" (the library is a library) or uses film-lab words.
 *  - An older build's Delete all is never "you deleted" (`allowYouDeleted` is for the one line that is about this build's own Delete all).
 */

/** The words docs 16 rule 5 bans, as whole words (a word that only starts with one, such as "pressed", is not it). */
export const BANNED_WORDS = [
  'film stock', 'roll', 'exposure', 'light table', 'print lab', 'pigment', 'color dna', 'press', 'issue', 'vol\\.', 'romanticized',
  'magic', 'studio', 'ritual', 'develop', 'seamless', 'effortless', 'unleash', 'elevate',
]

const BANNED = new RegExp(`\\b(${BANNED_WORDS.join('|')})(?![a-z])`, 'i')

export function assertPlainCopy(line: string, options: { allowYouDeleted?: boolean; maxLength?: number } = {}): void {
  assert.equal(typeof line, 'string')
  assert.notEqual(line.trim(), '', 'a line is not empty')
  assert.doesNotMatch(line, BANNED, `a word docs 16 bans: ${line}`)
  assert.doesNotMatch(line, /archive|darkroom|negative/i, `film-lab or "archive" word: ${line}`)
  assert.doesNotMatch(line, /!/, `no exclamation marks: ${line}`)
  assert.doesNotMatch(line, /undefined|NaN|\[object/, `a value that was not filled in: ${line}`)
  assert.doesNotMatch(line, /^[a-z]/, `sentence case starts with a capital: ${line}`)
  assert.doesNotMatch(line, / {2}/, `a double space: ${line}`)
  if (!options.allowYouDeleted) assert.doesNotMatch(line, /\byou (have )?delet/i, `never "you deleted" here: ${line}`)
  if (options.maxLength !== undefined) assert.ok(line.length <= options.maxLength, `too long (${line.length}): ${line}`)
}
