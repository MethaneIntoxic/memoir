import { useCallback, useEffect, useLayoutEffect, useRef } from 'react'
import type { ComposeWork, Extras } from '../extras.ts'
import type { Memoir } from '../types.ts'

const PAUSE_MS = 700

type Unfinished = {
  /** The open memoir when it has changes that are not in the library, else null. */
  draft: Memoir | null
  /** The New memoir form when it holds something, else null. The same object until something in it changes. */
  compose: ComposeWork | null
  /** The stored copy the open memoir's changes were made on. Read when the copy is written. */
  draftBase: () => Memoir | null
}

/**
 * Keeps a copy of work that is not saved yet, a moment after each change and again when the page goes away, and removes the copy once the
 * work is saved or discarded. The browser's "leave this page?" question is only asked while a change has not been copied.
 */
export function useUnfinishedWork(extras: Extras, { draft, compose, draftBase }: Unfinished) {
  // What was last asked to be kept, and what is known to be on the device. They differ while a copy is being written, or when it failed.
  const asked = useRef<{ draft: Memoir | null; compose: ComposeWork | null }>({ draft: null, compose: null })
  const landed = useRef<{ draft: Memoir | null; compose: ComposeWork | null }>({ draft: null, compose: null })
  const live = useRef({ draft, compose, draftBase })
  useLayoutEffect(() => { live.current = { draft, compose, draftBase } })

  // The store runs these in the order they are asked for, so a removal is never overtaken by the copy it removes.
  const flush = useCallback(() => {
    const { draft: memoir, compose: work, draftBase: base } = live.current
    const before = asked.current
    asked.current = { draft: memoir, compose: work }
    if (memoir !== before.draft) {
      if (before.draft && before.draft.id !== memoir?.id) void extras.dropDraft(before.draft.id).catch(() => undefined)
      if (memoir) void extras.saveDraft(memoir, base()).then(() => { landed.current.draft = memoir }, () => undefined)
    }
    if (work !== before.compose) {
      if (work) void extras.saveCompose(work).then(() => { landed.current.compose = work }, () => undefined)
      else void extras.dropCompose().catch(() => undefined)
    }
  }, [extras])

  // Nothing left to keep is acted on at once: a saved or discarded memoir must not come back.
  const nothing = draft === null && compose === null
  useEffect(() => {
    const timer = window.setTimeout(flush, nothing ? 0 : PAUSE_MS)
    return () => window.clearTimeout(timer)
  }, [draft, compose, nothing, flush])

  useEffect(() => {
    const onHide = () => { if (document.visibilityState === 'hidden') flush() }
    const onLeave = (event: BeforeUnloadEvent) => {
      const { draft: openDraft, compose: openCompose } = live.current
      flush()
      const safe = (openDraft === null || openDraft === landed.current.draft) && (openCompose === null || openCompose === landed.current.compose)
      if (safe) return
      event.preventDefault()
      event.returnValue = ''
    }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', onLeave)
    return () => {
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', onLeave)
    }
  }, [flush])

  /** The copy just read back is what the device already holds. */
  const noteTaken = useCallback((taken: { draft?: Memoir; compose?: ComposeWork }) => {
    asked.current = { draft: taken.draft ?? null, compose: taken.compose ?? null }
    landed.current = { ...asked.current }
  }, [])

  return { noteTaken }
}
