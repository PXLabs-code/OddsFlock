'use client'
import { useEffect, useReducer, useRef, useState, type ReactNode } from 'react'
import { AlertCircle, ArrowUpRight, ChevronDown, RefreshCw } from 'lucide-react'
import {
  AgentError,
  createHubClient,
  type DirectoryResults,
  type DirectoryKey,
} from '../../../packages/agent-client/v3'
import { seriesBook } from '@/v31/series/registry'
import { language, navigate, useHydrated } from '../agents/common'
import { seriesName } from '../v3/series'
import { odds } from '../v3/format'
import { changeUrl } from './tabs'

export function useRemote<K extends DirectoryKey>(
  key: K,
  args: Record<string, string>,
  poll = 0,
  enabled = true,
) {
  const body = JSON.stringify(args)
  const tag = key + body
  const [version, reload] = useReducer((n) => n + 1, 0)
  const [state, set] = useState<{
    tag: string
    data?: DirectoryResults[K]
    error?: boolean
    retryAt?: number
  }>()
  // Keep each query's cooldown across visibility changes and tab switches.
  // It controls only reads. No pending action or signature is stored here.
  const blocked = useRef(new Map<string, number>())
  useEffect(() => {
    if (!enabled) return
    let active = true,
      busy = false
    const controller = new AbortController()
    const read = async () => {
      if (!active || busy || document.hidden) return
      const retryAt = blocked.current.get(tag) ?? 0
      if (Date.now() < retryAt) {
        set({ tag, error: true, retryAt })
        return
      }
      blocked.current.delete(tag)
      busy = true
      try {
        const data = await createHubClient({ origin: window.location.origin }).call(
          key,
          JSON.parse(body),
          controller.signal,
        )
        if (active) set({ tag, data })
      } catch (e) {
        if (!active) return
        const seconds = e instanceof AgentError ? e.retryAfterSeconds : undefined
        const until = seconds ? Date.now() + seconds * 1000 : undefined
        if (until) blocked.current.set(tag, until)
        set({ tag, error: true, retryAt: until })
      } finally {
        busy = false
      }
    }
    void read()
    const timer = poll ? setInterval(read, poll) : undefined
    document.addEventListener('visibilitychange', read)
    return () => {
      active = false
      controller.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', read)
    }
  }, [body, tag, key, poll, enabled, version])
  const current = state?.tag === tag && enabled ? state : undefined
  return {
    data: current?.data,
    failed: !!current?.error,
    retryAt: current?.retryAt,
    retry: () => {
      if (Date.now() < (blocked.current.get(tag) ?? 0)) return
      set(undefined)
      reload()
    },
  }
}
export const compact = (n: number) => n.toLocaleString('en-US')
export const percent = (bps: number | null) => (bps == null ? '—' : odds(bps))
export const brier = (score: number | null) => (score == null ? '—' : (score / 100_000_000).toFixed(4))
export function money(micro: string, withSign = false) {
  const raw = BigInt(micro)
  const cents = ((raw < 0n ? -raw : raw) + 5000n) / 10000n
  return (
    (raw < 0n ? '−' : raw > 0n && withSign ? '+' : '') +
    (cents / 100n).toLocaleString('en-US') +
    '.' +
    (cents % 100n).toString().padStart(2, '0')
  )
}
export const tone = (amount: string) =>
  BigInt(amount) < 0n ? 'hx-loss' : BigInt(amount) > 0n ? 'hx-profit' : ''
function RetryRead({ en, retry, at }: { en: boolean; retry: () => void; at: number }) {
  const t = language(en)
  const [remaining, show] = useState(() => Math.max(0, Math.ceil((at - Date.now()) / 1000)))
  useEffect(() => {
    if (!at) return
    const timer = setInterval(() => {
      const next = Math.max(0, Math.ceil((at - Date.now()) / 1000))
      show(next)
      if (!next) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [at])
  return (
    <button type="button" disabled={remaining > 0} onClick={retry}>
      <RefreshCw size={14} />
      {t('重试', 'Retry')}
      {remaining ? ' · ' + remaining + 's' : ''}
    </button>
  )
}
export function Wait({
  en,
  failed,
  retry,
  retryAt = 0,
  small = false,
}: {
  en: boolean
  failed: boolean
  retry: () => void
  retryAt?: number
  small?: boolean
}) {
  const t = language(en)
  if (!failed)
    return (
      <div className={'hx-loading ' + (small ? 'hx-small' : '')} role="status">
        <span className="sr-only">{t('正在读取…', 'Loading…')}</span>
        <i />
        <i />
        <i />
      </div>
    )
  return (
    <div className="hx-alert" role="alert">
      <AlertCircle size={17} />
      <span>
        {t('暂时无法核实数据，请稍后重试。', 'Data could not be verified. Please retry shortly.')}
      </span>
      <RetryRead key={retryAt} en={en} retry={retry} at={retryAt} />
    </div>
  )
}
export function BadQuery({ en, route }: { en: boolean; route: string }) {
  const t = language(en)
  return (
    <div className="hx-alert" role="alert">
      <AlertCircle size={17} />
      {t('链接参数无效。', 'Invalid link parameters.')}
      <a href={navigate(en) + route + '/'}>
        {t('重置', 'Reset')}
        <ArrowUpRight size={15} />
      </a>
    </div>
  )
}
export function Stats({ items }: { items: readonly [string, ReactNode, ReactNode?][] }) {
  return (
    <dl className="hx-stats">
      {items.map(([label, value, caption]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
          {caption && <dd className="hx-caption">{caption}</dd>}
        </div>
      ))}
    </dl>
  )
}
export function ChooseSeries({
  en,
  slug,
  onChange,
  disabled = false,
}: {
  en: boolean
  slug: string
  onChange?: (value: string) => void
  disabled?: boolean
}) {
  const hydrated = useHydrated()
  return (
    <label className="hx-picker">
      <select
        value={slug}
        disabled={!hydrated || disabled}
        aria-label={en ? 'Choose market series' : '切换市场系列'}
        onChange={(e) => (onChange ? onChange(e.target.value) : changeUrl({ series: e.target.value }))}
      >
        {seriesBook.map((s) => (
          <option key={s.slug} value={s.slug}>
            {seriesName(s, en)} · {s.catalogue.length}
          </option>
        ))}
      </select>
      <ChevronDown size={15} />
    </label>
  )
}
