'use client'
import { useState } from 'react'
import { ArrowDownWideNarrow, Search, Star, X } from 'lucide-react'
import type { V3Market, V3Side } from '@/v3/types'
import { language } from '../agents/common'
import { Coin, assetName, odds, px, state, usd, utc } from './format'

type Props = {
  en: boolean
  markets: V3Market[]
  current: number
  display: (m: V3Market, side?: V3Side) => void
  favorites: readonly number[]
  toggle: (id: number) => void
}
export function MarketList({ en, markets, current, display, favorites, toggle }: Props) {
  const t = language(en)
  const [tab, setTab] = useState(markets.some((m) => m.status === 'open') ? 'open' : 'closed')
  const [filter, search] = useState('')
  const [sort, order] = useState('soon')
  const dates = Array.from(
    new Set(markets.filter((m) => m.status === 'open').map((m) => m.closesAt)),
  ).sort((a, b) => a - b)
  const options = [
    ['open', t('交易中', 'Open')],
    ['closed', t('已截止', 'Closed')],
    ['star', t('收藏', 'Starred')],
  ]
  const text = filter.trim().toLowerCase()
  const found = markets
    .filter((m) => {
      const category =
        tab === 'star'
          ? favorites.includes(m.marketId)
          : tab === 'open'
            ? m.status === 'open'
            : m.status !== 'open'
      return (
        category &&
        (!text ||
          [
            m.asset,
            assetName(m.asset),
            '#' + m.marketId,
            usd(m.targetE8).replaceAll(',', ''),
            utc(m.closesAt),
          ].some((v) => v.toLowerCase().includes(text)))
      )
    })
    .sort((a, b) => {
      const diff =
        sort === 'volume'
          ? Number(BigInt(b.volumeMicro) - BigInt(a.volumeMicro))
          : sort === 'probability'
            ? b.yesBps - a.yesBps
            : sort === 'asset'
              ? a.asset.localeCompare(b.asset)
              : 0
      return diff || (tab === 'closed' ? -1 : 1) * (a.closesAt - b.closesAt) || a.marketId - b.marketId
    })
  const [limit, more] = useState(10)
  return (
    <section className="vx-card vx-list" id="markets" aria-labelledby="vx-list-title" tabIndex={-1}>
      <div className="vx-between vx-list-head">
        <h2 id="vx-list-title">
          {t('本系列市场', 'Series markets')}
          <span>{markets.length}</span>
        </h2>
        <div className="vx-search">
          <Search size={16} />
          <input
            type="search"
            aria-label={t('搜索市场', 'Search markets')}
            placeholder={t('搜索币种或价格', 'Asset or strike')}
            maxLength={45}
            value={filter}
            onChange={(e) => search(e.target.value)}
          />
          {filter && (
            <button type="button" onClick={() => search('')} aria-label={t('清空搜索', 'Clear search')}>
              <X size={14} />
            </button>
          )}
        </div>
      </div>
      <div className="vx-between vx-list-controls">
        <div className="vx-tabs" role="group" aria-label={t('市场状态', 'Market status')}>
          {options.map(([v, label]) => (
            <button
              key={v}
              aria-pressed={tab === v}
              onClick={() => {
                setTab(v)
                more(10)
              }}
            >
              {v === 'star' && <Star size={14} />}
              {label}
            </button>
          ))}
        </div>
        <label className="vx-sort">
          <ArrowDownWideNarrow size={15} />
          <select aria-label={t('排序', 'Sort')} value={sort} onChange={(e) => order(e.target.value)}>
            {[
              ['soon', tab === 'closed' ? t('最近截止', 'Latest') : t('即将截止', 'Closing soon')],
              ['volume', t('交易量', 'Volume')],
              ['probability', t('YES 概率', 'YES odds')],
              ['asset', t('币种', 'Asset')],
            ].map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="vx-row vx-table-title">
        <span>{t('市场与目标价', 'Market & strike')}</span>
        <span>{t('截止时间', 'Close')} UTC</span>
        <span>{t('交易量', 'Volume')}</span>
        <span>{t('市场概率', 'Market odds')}</span>
        <span />
      </div>
      {found.slice(0, limit).map((m) => (
        <div key={m.marketId} className="vx-row vx-listing" data-selected={m.marketId === current}>
          <button
            className="vx-row-main"
            aria-current={m.marketId === current ? 'true' : undefined}
            onClick={() => display(m)}
          >
            <Coin asset={m.asset} size={32} />
            <span>
              <b>
                {m.asset} ≥ {usd(m.targetE8)}
              </b>
              <small>
                #{m.marketId} · {assetName(m.asset)}
              </small>
            </span>
          </button>
          <button className="vx-row-date" onClick={() => display(m)}>
            <b>{utc(m.closesAt).slice(0, 5)}</b>
            <span>
              {utc(m.closesAt).slice(-5)}
              <i> UTC</i>
            </span>
          </button>
          <div className="vx-row-vol">
            {px(m.volumeMicro)}
            <small>pxUSDC</small>
          </div>
          {m.status === 'open' ? (
            <div className="vx-mini">
              {(['YES', 'NO'] as const).map((s) => (
                <button
                  type="button"
                  key={s}
                  data-side={s}
                  aria-label={
                    '#' +
                    m.marketId +
                    ' ' +
                    m.asset +
                    ' ' +
                    s +
                    ' ' +
                    odds(s === 'YES' ? m.yesBps : m.noBps)
                  }
                  onClick={() => display(m, s)}
                >
                  {s} <b>{odds(s === 'YES' ? m.yesBps : m.noBps)}</b>
                </button>
              ))}
            </div>
          ) : (
            <button className="vx-closed" onClick={() => display(m)}>
              {m.result && m.result !== 'VOID' ? t('已结算', 'Settled') + ' · ' : ''}
              {state(m, en)} ›
            </button>
          )}
          <button
            className="ax-icon vx-star"
            aria-pressed={favorites.includes(m.marketId)}
            onClick={() => toggle(m.marketId)}
            aria-label={t('收藏市场 ', 'Star market ') + '#' + m.marketId}
          >
            <Star size={17} fill={favorites.includes(m.marketId) ? 'currentColor' : 'none'} />
          </button>
        </div>
      ))}
      {!found.length && (
        <div className="vx-empty">
          {text
            ? t('未找到匹配的市场。', 'No matching markets.')
            : tab === 'star'
              ? t('点击星标，把常看的市场留在这里。', 'Star a market to see it here.')
              : t('此分类暂无市场。', 'No markets in this view.')}
        </div>
      )}
      {found.length > limit && (
        <button className="vx-more" onClick={() => more((n) => n + 12)}>
          {t('查看更多', 'Show more')} · {found.length - limit}
        </button>
      )}
      {!!dates.length && (
        <div className="vx-list-note">
          {dates.length}{' '}
          {t(
            '个交易截止时间 · 目标为美元收盘价，买卖报价由链上资金池决定。',
            'expiries · USD close determines the result. The on-chain pool sets trading odds.',
          )}
        </div>
      )}
    </section>
  )
}
