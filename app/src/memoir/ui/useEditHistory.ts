import { useState } from 'react'
import { EditSession, NO_HISTORY, type EditMeta, type HistoryState } from '../edit-history.ts'
import type { Memoir } from '../types.ts'

export type EditHistoryControls = {
  epoch: () => number
  open: (draft: Memoir) => void
  close: () => void
  record: (prev: Memoir, next: Memoir, meta: EditMeta) => void
  replace: (prev: Memoir | null, next: Memoir | null) => void
  rebase: (from: Memoir, to: Memoir) => void
  undo: (live: Memoir | null) => Memoir | null
  redo: (live: Memoir | null) => Memoir | null
  restoreFirst: (live: Memoir | null) => Memoir | null
}

const sameState = (a: HistoryState, b: HistoryState) =>
  a.canUndo === b.canUndo && a.canRedo === b.canRedo && a.canRestoreFirst === b.canRestoreFirst

/**
 * The undo history of the open editor. `controls` never change identity, so event handlers and
 * callbacks can hold them; `state` is what the toolbar shows and only changes when a button would.
 */
export function useEditHistory(): { state: HistoryState; controls: EditHistoryControls } {
  const [state, setState] = useState<HistoryState>(NO_HISTORY)
  const [controls] = useState<EditHistoryControls>(() => {
    const session = new EditSession<Memoir>((a, b) => a.id === b.id)
    const update = () => {
      const next = session.state()
      setState((current) => (sameState(current, next) ? current : next))
    }
    const run = <R,>(action: () => R): R => {
      const result = action()
      update()
      return result
    }
    return {
      epoch: () => session.epoch,
      open: (draft) => run(() => session.open(draft)),
      close: () => run(() => session.close()),
      record: (prev, next, meta) => run(() => session.record(prev, next, Date.now(), meta)),
      replace: (prev, next) => run(() => session.replace(prev, next)),
      rebase: (from, to) => run(() => session.rebase(from, to)),
      undo: (live) => run(() => session.undo(live)),
      redo: (live) => run(() => session.redo(live)),
      restoreFirst: (live) => run(() => session.restoreFirst(live)),
    }
  })
  return { state, controls }
}
