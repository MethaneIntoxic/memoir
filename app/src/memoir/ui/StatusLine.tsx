/**
 * Screen-reader announcement of the current activity. Visible feedback is given in
 * place (buttons, progress, toasts); this keeps assistive tech informed of the rest.
 */
export function StatusLine({ stage }: { stage: string }) {
  return (
    <p className="sr-only" role="status" aria-live="polite">
      {stage === 'Idle' ? '' : stage}
    </p>
  )
}
