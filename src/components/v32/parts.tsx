import type { ReactNode } from 'react'
import { language, CopyValue } from '../agents/common'
import { CircleCheck, CircleDashed, CirclePause } from 'lucide-react'
import type { FastReport } from '@/v32/model'

export const count = (n: number) => n.toLocaleString('en-US')
export const duration = (s: number) => {
  const seconds = Math.max(0, Math.floor(s))
  return [Math.floor(seconds / 60), seconds % 60].map((n) => String(n).padStart(2, '0')).join(':')
}

export function Stamp({
  sec,
  date = false,
  relativeTo,
  local = false,
}: {
  sec: number | null
  date?: boolean
  relativeTo?: number
  local?: boolean
}) {
  if (sec == null) return <>—</>
  const d = new Date(sec * 1000)
  const iso = d.toISOString()
  const pad = (n: number) => String(n).padStart(2, '0')
  const value = local
    ? [pad(d.getMonth() + 1), pad(d.getDate())].join('-') +
      ' ' +
      [d.getHours(), d.getMinutes(), d.getSeconds()].map(pad).join(':')
    : iso.slice(5, 19).replace('T', ' ')
  const earlier = relativeTo != null && new Date(relativeTo * 1000)
  const crossed =
    earlier &&
    (local
      ? d.toDateString() !== earlier.toDateString()
      : iso.slice(0, 10) !== earlier.toISOString().slice(0, 10))
  return (
    <time title={iso} dateTime={iso}>
      {value.slice(date || crossed ? 0 : 6)}
    </time>
  )
}

export function Facts({ items }: { items: [string, ReactNode][] }) {
  return (
    <dl className="lab-facts">
      {items.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  )
}

export function ID({ text, en, title }: { text: string; en: boolean; title: string }) {
  return (
    <dd className="lab-id">
      <code>{text}</code>
      <CopyValue en={en} text={text} iconOnly title={language(en)('复制', 'Copy ') + title} />
    </dd>
  )
}

export function Flag({ status, en }: { status: FastReport['status']; en: boolean }) {
  const t = language(en)
  const Icon = status === 'passed' ? CircleCheck : status === 'running' ? CircleDashed : CirclePause
  return (
    <span className={'lab-flag lab-' + status}>
      <Icon size={14} />
      {status === 'passed'
        ? t('已通过', 'Passed')
        : status === 'running'
          ? t('进行中', 'Running')
          : t('已停止', 'Stopped')}
    </span>
  )
}
