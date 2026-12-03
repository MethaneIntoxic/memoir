import { currentUsage, describeUsage, type Usage, type UsageKind } from '../usage.ts'

/** More blocks than this stop being readable, so the words stand alone. */
const MAX_BLOCKS = 10

type UsageMeterProps = {
  /** What the server last said. Null (unknown) shows nothing. */
  usage: Usage | null
  kind?: UsageKind
}

/** One square per memoir for the day: black while it is left, an outline once it is used. */
export function UsageMeter({ usage, kind = 'memoirs' }: UsageMeterProps) {
  const live = currentUsage(usage)
  if (!live) return null

  const description = describeUsage(live, kind)
  const left = description.state === 'open' ? description.remaining : 0
  const noun = kind === 'memoirs' ? 'memoirs' : 'rewrites'

  return (
    <div className="usage-meter" role="group" aria-label="Daily limit" data-state={description.state}>
      {description.limit > 0 && description.limit <= MAX_BLOCKS ? (
        <span className="usage-blocks" role="img" aria-label={`${left} of ${description.limit} ${noun} left today`}>
          {Array.from({ length: description.limit }, (_, index) => (
            <span key={index} className={index < left ? 'usage-block is-left' : 'usage-block'} />
          ))}
        </span>
      ) : null}
      <p className="usage-text">{description.text}</p>
    </div>
  )
}
