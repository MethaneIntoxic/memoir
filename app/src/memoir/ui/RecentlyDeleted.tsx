import { memoirName } from '../capsule.ts'
import { formatFullDay, memoirDay } from '../day-date.ts'
import { trashDaysLeft, type DeletedMemoir } from '../extras.ts'
import { useToday } from './useToday.ts'

/** Deleted memoirs that can still be put back. Nothing is shown when there are none. */
export function RecentlyDeleted({ deleted, busy, onPutBack, onDeleteNow }: {
  deleted: readonly DeletedMemoir[]
  busy: boolean
  onPutBack: (memoirId: string) => void
  onDeleteNow: (memoirId: string) => void
}) {
  const today = useToday()
  if (!deleted.length) return null
  return (
    <section className="settings-section" aria-labelledby="settings-deleted-title">
      <h2 id="settings-deleted-title">Recently deleted</h2>
      <ul className="settings-deleted" role="list">
        {deleted.map(({ memoir, deletedAt }) => {
          const name = memoirName(memoir, today)
          const days = trashDaysLeft(deletedAt, new Date())
          return (
            <li key={memoir.id}>
              <div>
                <strong>{name}</strong>
                <span>{formatFullDay(memoirDay(memoir))} · {days} {days === 1 ? 'day' : 'days'} left</span>
              </div>
              <div className="row">
                <button type="button" className="btn btn-secondary btn-sm" disabled={busy} onClick={() => onPutBack(memoir.id)} aria-label={`Put back ${name}`}>Put back</button>
                <button type="button" className="btn btn-quiet btn-sm" disabled={busy} onClick={() => onDeleteNow(memoir.id)} aria-label={`Delete now: ${name}`}>Delete now</button>
              </div>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
