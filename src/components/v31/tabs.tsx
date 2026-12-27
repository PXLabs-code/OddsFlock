'use client'
import { useSyncExternalStore } from 'react'
import { Activity, ChartNoAxesColumn, ChevronRight, LockKeyhole, ShieldCheck } from 'lucide-react'
import { seriesBySlug } from '@/v31/series/registry'
import { useWallet } from '../wallet'
import { language, navigate } from '../agents/common'
import type { HubPage } from './shell'

const subscribe = (fn: () => void) => {
  window.addEventListener('popstate', fn)
  window.addEventListener('px:hub', fn)
  return () => {
    window.removeEventListener('popstate', fn)
    window.removeEventListener('px:hub', fn)
  }
}
const here = () => window.location.search
const server = () => ''
export const useHubParams = () => new URLSearchParams(useSyncExternalStore(subscribe, here, server))
export function changeUrl(props: Record<string, string | null>, replace = false) {
  const url = new URL(window.location.href)
  for (const [k, v] of Object.entries(props)) {
    if (!v) url.searchParams.delete(k)
    else url.searchParams.set(k, v)
  }
  if (url.href === window.location.href) return
  if (replace) window.history.replaceState({}, '', url)
  else window.history.pushState({}, '', url)
  window.dispatchEvent(new Event('px:hub'))
}
export function HubTabs({ en, page }: { en: boolean; page: HubPage }) {
  const { blocked } = useWallet()
  const params = useHubParams()
  const s = seriesBySlug(params.get('series') ?? 'v3')
  const suffix = s && s.slug !== 'v3' ? '?series=' + s.slug : ''
  const t = language(en)
  return (
    <div className="hx-header">
      <nav aria-label={t('Agent 工作台', 'Agent workspace')} className="hx-tabs">
        {(
          [
            ['agents', t('预测榜', 'Rankings'), ChartNoAxesColumn],
            ['delegate', blocked ? t('钱包查询', 'Lookup') : t('授权钱包', 'Agent wallet'), LockKeyhole],
            ['status', t('结算状态', 'Settlements'), Activity],
          ] as const
        ).map(([id, label, Icon]) => (
          <a
            key={id}
            aria-current={page === id ? 'page' : undefined}
            href={navigate(en) + id + '/' + suffix}
          >
            <Icon size={16} />
            {label}
          </a>
        ))}
      </nav>
      <div className="hx-environment">
        <ShieldCheck size={15} />
        {t('Base Vibenet 测试网', 'Base Vibenet testnet')}
        <ChevronRight size={13} />
        pxUSDC
      </div>
    </div>
  )
}
