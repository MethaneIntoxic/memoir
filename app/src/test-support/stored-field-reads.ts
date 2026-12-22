/*
 * The outputs (slideshow, carousel, poster, video) must not read a memoir's own words, feeling, people or places themselves: those come from
 * `memoir/day-details.ts`, whose readers hide them while a memoir is sealed and (for the three files) leave out the people. This finds the reads
 * a source file should not have. It looks at the text of a module, so it is a guard and not a proof; it catches the ways a field is usually
 * reached: `memoir.people`, `draft?.feeling`, `m['places']`, `const { ownWords } = memoir`, a destructured parameter, and the sealed-aware
 * readers (`namesOf`, `feelingOf`, `ownWordsOf`, `placesOf`) called from outside day-details. The details object (`details.people`,
 * `input.details.ownWords`) is what the outputs are meant to use, and is not a hit.
 */

const FIELDS = 'ownWords|feeling|people|places'
const READERS = 'namesOf|feelingOf|ownWordsOf|placesOf|ownNames|peopleOf'

/** Comments out of the way, so a sentence about "people" is not a read. Strings stay: a field name in brackets is a read. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1')
}

const PROPERTY = new RegExp(`(?<!\\bdetails)\\s*\\??\\.\\s*(${FIELDS})\\b`, 'g')
const BRACKET = new RegExp(`\\[\\s*['"\`](${FIELDS})['"\`]\\s*\\]`, 'g')
// `const { people } = memoir`, `{ ownWords: words } = draft`: any pattern naming a field that is not taken from `details`.
const DESTRUCTURE = new RegExp(`\\{[^{}]*\\b(${FIELDS})\\b[^{}]*\\}\\s*=\\s*(?!\\s)(?!details\\b)(?!=)`, 'g')
// A parameter pattern: `({ people }) =>`, `function f({ ownWords }: Memoir)`.
const PARAMETER = new RegExp(`\\(\\s*\\{[^{}]*\\b(${FIELDS})\\b[^{}]*\\}\\s*[:),]`, 'g')
const READER = new RegExp(`\\b(${READERS})\\s*\\(`, 'g')

/** Each place the source reads a stored field or calls a sealed-aware reader, as a short piece of the source. Empty when it reads none. */
export function storedFieldReads(source: string): string[] {
  const text = withoutComments(source)
  const hits: string[] = []
  for (const pattern of [PROPERTY, BRACKET, DESTRUCTURE, PARAMETER, READER]) {
    for (const match of text.matchAll(pattern)) hits.push(match[0].trim().replace(/\s+/g, ' '))
  }
  return hits
}
