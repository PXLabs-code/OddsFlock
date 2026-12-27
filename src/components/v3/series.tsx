'use client'
import { createContext, useContext } from 'react'
import { ChevronDown, Layers3, Shuffle, ArrowUpRight, WalletCards } from 'lucide-react'
import { seriesBook, seriesPath, type MarketSeries } from '@/v31/series/registry'
import { useWallet } from '../wallet'
import { language, navigate, pathPrefix, useHydrated } from '../agents/common'

export const SeriesContext = createContext<MarketSeries>(seriesBook[0])
export function useSeries() {
  const value = useContext(SeriesContext)
  return {
    ...value,
    apiPath: pathPrefix + seriesPath(value.slug),
    query: value.slug === 'v3' ? '' : '?series=' + value.slug,
  }
}
export function seriesName(s: MarketSeries, en: boolean) {
  const t = language(en)
  if (s.slug === 'v3') return t('综合市场', 'Core markets')
  if (s.slug === 'weekly') return t('周度市场', 'Weekly')
  if (s.slug === 'daily') return t('日度市场', 'Daily')
  const assets = Array.from(new Set(s.catalogue.map((r) => r.asset))).join(' / ')
  const hour = s.period === 3600
  const suffix = s.slug.endsWith('-a') ? ' A' : s.slug.endsWith('-b') ? ' B' : ''
  if (suffix) return assets + ' · 1H' + suffix
  const date = new Date(s.catalogue[0].closesAt * 1000).toISOString()
  return (
    assets +
    ' · ' +
    (hour ? '1H ' : s.period === 604800 ? '1W ' : '1D ') +
    date.slice(5, 10) +
    (hour ? ' ' + date.slice(11, 16) : '')
  )
}
export function SeriesSwitch({ en, page }: { en: boolean; page: string }) {
  const t = language(en)
  const hydrated = useHydrated()
  const { slug, catalogue, query } = useSeries()
  const { blocked, ready } = useWallet()
  const base = navigate(en) + (page === 'markets' ? '' : page + '/')
  const count = seriesBook.reduce((n, s) => n + s.catalogue.length, 0)
  return (
    <section className="vx-switch" data-readonly={blocked} aria-label={t('合约系列', 'Market series')}>
      <label className="vx-series-select">
        <Layers3 size={16} />
        <select
          value={slug}
          disabled={!hydrated}
          aria-label={t('切换市场系列', 'Choose market series')}
          onChange={(e) => {
            if (e.target.value === 'eth-v2') {
              location.assign(navigate(en) + 'eth/')
              return
            }
            const s = seriesBook.find((b) => b.slug === e.target.value)
            if (s) location.assign(base + (s.slug === 'v3' ? '' : '?series=' + s.slug))
          }}
        >
          {seriesBook.map((s) => (
            <option value={s.slug} key={s.slug}>
              {seriesName(s, en)} · {s.catalogue.length}
            </option>
          ))}
          <option value="eth-v2">{t('原生测试 ETH · V2', 'Native test ETH · V2')}</option>
        </select>
        <ChevronDown size={15} />
      </label>
      <span className="vx-switch-count">
        {catalogue.length} / {count} {t('个市场', 'markets')}
      </span>
      <span className="vx-switch-note">
        {t('每个系列独立计账', 'Each series has a separate balance')}
      </span>
      {!blocked && (
        <div className="vx-switch-links">
          {ready && (
            <a href={navigate(en) + 'delegate/' + query}>
              <WalletCards size={15} />
              {t('授权钱包', 'Agent wallet')}
            </a>
          )}
          <a href={navigate(en) + 'status/' + query}>
            <Shuffle size={15} />
            {t('结算状态', 'Settlements')}
            <ArrowUpRight size={13} />
          </a>
        </div>
      )}
    </section>
  )
}
