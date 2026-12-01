import type { ReactNode } from 'react'

// ---------------------------------------------------------------------------
// Shared presentational primitives for the desktop application.
// No gradients, blur or transparency: the window is an opaque white surface
// with a blue accent, which also keeps WebView2 repaints cheap while scrolling.
// ---------------------------------------------------------------------------

export function Logo({ className = 'h-9 w-9' }: { className?: string }) {
  return (
    <svg viewBox="0 0 48 48" className={className} aria-hidden="true">
      <rect width="48" height="48" rx="12" fill="#2563eb" />
      <g stroke="#ffffff" strokeOpacity="0.9" strokeWidth="1.8">
        <line x1="24" y1="13" x2="14" y2="32" />
        <line x1="14" y1="32" x2="34" y2="32" />
        <line x1="34" y1="32" x2="24" y2="13" />
      </g>
      <g fill="#ffffff">
        <circle cx="24" cy="13" r="3" />
        <circle cx="14" cy="32" r="3" />
        <circle cx="34" cy="32" r="3" />
      </g>
    </svg>
  )
}

export function Card({
  children,
  className = '',
}: {
  children: ReactNode
  className?: string
}) {
  return <section className={`card ${className}`}>{children}</section>
}

export function CardHead({
  title,
  detail,
  action,
}: {
  title: string
  detail?: string
  action?: ReactNode
}) {
  return (
    <div className="flex items-start justify-between gap-4 border-b border-slate-100 px-5 py-4">
      <div className="min-w-0">
        <h3 className="text-[13.5px] font-semibold text-slate-900">{title}</h3>
        {detail && <p className="mt-0.5 text-xs text-slate-500">{detail}</p>}
      </div>
      {action}
    </div>
  )
}

const TONES = {
  blue: 'bg-blue-50 text-blue-700',
  green: 'bg-emerald-50 text-emerald-700',
  amber: 'bg-amber-50 text-amber-700',
  red: 'bg-rose-50 text-rose-700',
  slate: 'bg-slate-100 text-slate-600',
} as const

export type Tone = keyof typeof TONES

export function Badge({
  children,
  tone = 'slate',
}: {
  children: ReactNode
  tone?: Tone
}) {
  return <span className={`chip ${TONES[tone]}`}>{children}</span>
}

const BARS = {
  blue: 'bg-blue-600',
  green: 'bg-emerald-500',
  amber: 'bg-amber-500',
  red: 'bg-rose-500',
  slate: 'bg-slate-400',
} as const

export function Bar({
  value,
  tone = 'blue',
  className = '',
}: {
  value: number
  tone?: keyof typeof BARS
  className?: string
}) {
  const clamped = Math.min(100, Math.max(0, Number.isFinite(value) ? value : 0))
  return (
    <div className={`h-1.5 w-full overflow-hidden rounded-full bg-slate-100 ${className}`}>
      <div className={`h-full rounded-full ${BARS[tone]}`} style={{ width: `${clamped}%` }} />
    </div>
  )
}

export function Stat({
  label,
  value,
  hint,
  tone = 'slate',
}: {
  label: string
  value: ReactNode
  hint?: string
  tone?: Tone
}) {
  return (
    <div className="card px-5 py-4">
      <div className="flex items-center justify-between gap-3">
        <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-slate-500">
          {label}
        </p>
        <span className={`h-2 w-2 rounded-full ${BARS[tone === 'slate' ? 'slate' : tone]}`} />
      </div>
      <p className="mt-2 text-[26px] font-semibold leading-none tracking-tight text-slate-900">
        {value}
      </p>
      {hint && <p className="mt-2 text-xs text-slate-500">{hint}</p>}
    </div>
  )
}

export function KeyValue({
  label,
  value,
  mono = false,
}: {
  label: string
  value: ReactNode
  mono?: boolean
}) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-slate-100 py-2.5 last:border-0">
      <span className="shrink-0 text-xs text-slate-500">{label}</span>
      <span
        className={`min-w-0 truncate text-right text-xs text-slate-800 ${
          mono ? 'font-mono text-[11.5px]' : 'font-medium'
        }`}
      >
        {value || <span className="text-slate-400">—</span>}
      </span>
    </div>
  )
}

export function Empty({ title, hint }: { title: string; hint?: string }) {
  return (
    <div className="flex flex-col items-center justify-center px-6 py-14 text-center">
      <div className="flex h-10 w-10 items-center justify-center rounded-full bg-slate-100">
        <span className="h-2 w-2 rounded-full bg-slate-400" />
      </div>
      <p className="mt-3 text-sm font-medium text-slate-700">{title}</p>
      {hint && <p className="mt-1 max-w-sm text-xs text-slate-500">{hint}</p>}
    </div>
  )
}

export function Loading({ label = 'Loading live data...' }: { label?: string }) {
  return (
    <div className="flex items-center gap-2.5 px-1 py-10 text-sm text-slate-500">
      <span className="h-2 w-2 animate-pulse rounded-full bg-blue-600" />
      {label}
    </div>
  )
}

export function ErrorNote({ message }: { message: string }) {
  return (
    <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-xs text-rose-700 break-words">
      {message}
    </div>
  )
}

/**
 * A value the service does not report. The em dash is the value; `reason`
 * explains why it is missing and is shown as a tooltip so the table stays
 * readable.
 */
export function Unavailable({ reason }: { reason: string }) {
  return (
    <span title={reason} className="cursor-help text-slate-400">
      —
    </span>
  )
}

export function stateTone(state: string): Tone {
  switch (state.toUpperCase()) {
    case 'RUNNING':
    case 'ASSIGNED':
    case 'LEASED':
    case 'ADMITTED':
    case 'OFFLOADED':
      return 'blue'
    case 'COMPLETED':
    case 'FINISHED':
      return 'green'
    case 'FAILED':
    case 'ABANDONED':
      return 'red'
    case 'CANCELLED':
    case 'PENDING':
      return 'slate'
    default:
      return 'amber'
  }
}

export function nodeTone(status: string): Tone {
  switch (status.toLowerCase()) {
    case 'online':
      return 'green'
    case 'suspect':
      return 'amber'
    case 'offline':
      return 'red'
    default:
      return 'slate'
  }
}

export const ICONS: Record<string, string> = {
  dashboard: 'M4 13h6V4H4v9Zm0 7h6v-5H4v5Zm10 0h6V11h-6v9Zm0-16v5h6V4h-6Z',
  cluster: 'M12 3v5m0 8v5M3 12h5m8 0h5M7.8 7.8l3 3m2.4 2.4 3 3m0-8.4-3 3m-2.4 2.4-3 3',
  tasks: 'M5 4h14v16H5zM8 9h8M8 13h8M8 17h5',
  agent: 'M6 9h12a1 1 0 0 1 1 1v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-8a1 1 0 0 1 1-1Zm6-5v5M9.5 13.5h.01M14.5 13.5h.01M9 17h6',
  settings:
    'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm8-3a8 8 0 0 0-.1-1l2-1.5-2-3.4-2.3 1a8 8 0 0 0-1.7-1L15.5 3h-4l-.4 2.6a8 8 0 0 0-1.7 1l-2.3-1-2 3.4L7 11a8 8 0 0 0 0 2l-2 1.5 2 3.4 2.3-1a8 8 0 0 0 1.7 1l.4 2.6h4l.4-2.6a8 8 0 0 0 1.7-1l2.3 1 2-3.4-2-1.5c.1-.3.1-.7.1-1Z',
  plus: 'M12 5v14M5 12h14',
  link: 'M9.5 14.5 14.5 9.5M7 17a3.5 3.5 0 0 1 0-5l2-2M17 7a3.5 3.5 0 0 1 0 5l-2 2',
  copy: 'M9 9h10v10H9zM5 15V5h10',
  refresh: 'M20 12a8 8 0 1 1-2.3-5.6M20 4v5h-5',
  pause: 'M9 5v14M15 5v14',
  play: 'M8 5l11 7-11 7V5Z',
  stop: 'M6 6h12v12H6z',
  check: 'M5 12.5 9.5 17 19 7',
  alert: 'M12 8v5m0 3.5v.5M12 3l9 17H3L12 3Z',
  chevron: 'M9 6l6 6-6 6',
  logout: 'M15 12H4m4-4-4 4 4 4m6-11h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5',
}

export function Icon({
  name,
  className = 'h-4 w-4',
}: {
  name: keyof typeof ICONS | string
  className?: string
}) {
  return (
    <svg
      viewBox="0 0 24 24"
      className={className}
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={ICONS[name] ?? ICONS.dashboard} />
    </svg>
  )
}
