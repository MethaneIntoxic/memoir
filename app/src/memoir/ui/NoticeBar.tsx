import type { ReactNode } from 'react'

type NoticeBarProps = {
  /** Short heading, shown in bold. */
  title?: string
  children: ReactNode
  /** A save that did not work is an alert; a backup nudge is a quiet region. */
  alert?: boolean
  label: string
  actions: ReactNode
  /** A list or a second paragraph under the sentence, before the buttons. */
  detail?: ReactNode
}

/** A calm bar above the screen. Never a modal, never blocks anything. */
export function NoticeBar({ title, children, alert = false, label, actions, detail }: NoticeBarProps) {
  return (
    <div className={alert ? 'resume-bar notice-bar is-alert' : 'resume-bar notice-bar'} role={alert ? 'alert' : 'region'} aria-label={label}>
      <p>
        {title ? <strong>{title}</strong> : null}
        {title ? ' ' : null}
        {children}
      </p>
      {detail ? <div className="notice-bar-detail">{detail}</div> : null}
      <div className="notice-bar-actions">{actions}</div>
    </div>
  )
}
