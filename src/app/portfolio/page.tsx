'use client'
import { useState } from 'react'
import Link from 'next/link'
import {
  Wallet,
  BriefcaseBusiness,
  TrendingUp,
  ArrowUpRight,
  Eye,
  EyeOff,
  History,
  Download,
} from 'lucide-react'
import { type Market, type Entry, DAY, UNIT, LOT, START, quote, status, stockValue } from '@domain/model'
import { equity, totals } from '@domain/engine'
import { useX } from '@/components/exchange'
import { cash, number, date, sign, marketPath } from '@/lib/utils'
import { Tabs, Empty, MarketLink, StateBadge } from '@/components/common'
import { MarketCard } from '@/components/market-card'
import { Series } from '@/components/series'
import { Button } from '@/components/ui/button'
const periods: Record<string, number> = { '1D': DAY, '1W': 7 * DAY, '1M': 30 * DAY, ALL: Infinity }
function exportJournal(entries: Entry[]) {
  const lines = [
    'time_utc,market,outcome_index,side,type,price_cents,shares,amount_credits,realized_pnl,balance',
  ]
  for (const e of entries)
    lines.push(
      [
        new Date(e.time).toISOString(),
        e.market,
        e.option,
        e.side,
        e.type,
        e.price,
        e.lots / LOT,
        e.amount / UNIT,
        e.realized / UNIT,
        e.balance / UNIT,
      ].join(','),
    )
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8' }))
  a.download = 'predictx-trades.csv'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 1000)
}
export default function Portfolio() {
  const { data, t, lang, now, hidden, toggleHidden } = useX()
  const [period, setPeriod] = useState('1W'),
    [tab, setTab] = useState('hold')
  const { wealth, value, profit, positions, entries } = totals(data, now)
  const start = period === 'ALL' ? Math.min(now - DAY, data.me.joined) : now - periods[period]
  const times = Array.from({ length: 97 }, (_, i) => Math.round(start + ((now - start) * i) / 96))
  // Sample on trades as well, so even a newly opened account can see the last fill.
  for (const e of entries.slice(-120)) if (e.time > start && e.time <= now) times.push(e.time - 1, e.time)
  const points = [...new Set(times)]
    .sort((a, b) => a - b)
    .map((time) => ({ time, value: equity(entries, data.markets, time) / UNIT }))
  const favorites = data.markets.filter((m) => data.me.favorites.includes(m.id))
  const settled = entries.filter((e) => e.type === 'settle').reverse()
  const names = { buy: t('买入', 'Buy'), sell: t('卖出', 'Sell'), settle: t('结算', 'Payout') }
  const idMap = new Map(data.markets.map((m) => [m.id, m]))
  const stats = [
    { name: t('可用余额', 'Available balance'), amount: cash(data.me.balance), icon: Wallet },
    { name: t('持仓价值', 'Position value'), amount: cash(value), icon: BriefcaseBusiness },
    { name: t('累计收益', 'All-time P&L'), amount: sign(profit) + cash(profit), icon: TrendingUp },
    {
      name: t('收益率', 'Return'),
      amount: sign(profit) + number((profit / START) * 100, 2, 2) + '%',
      icon: ArrowUpRight,
    },
  ]
  const none = (msg: string) => (
    <Empty title={msg}>
      <Button asChild variant="outline">
        <Link href="/">{t('浏览市场', 'Explore markets')}</Link>
      </Button>
    </Empty>
  )
  return (
    <>
      <div className="page-heading">
        <h1>{t('投资组合', 'Portfolio')}</h1>
        <span className="demo-label">{t('模拟账户 · 积分', 'Demo · Credits')}</span>
        <Link href="/web3/?view=holdings" className="w3-portfolio-link">
          {t('链上持仓', 'On-chain positions')} <ArrowUpRight size={15} />
        </Link>
      </div>
      <section className="portfolio-overview panel">
        <div className="portfolio-info">
          <div className="inline-flex items-center gap-1 muted">
            {t('总资产', 'Total equity')}
            <button
              className="icon-btn"
              aria-label={t('切换金额可见性', 'Toggle balance visibility')}
              aria-pressed={hidden}
              title={hidden ? t('显示金额', 'Show figures') : t('隐藏金额', 'Hide figures')}
              onClick={toggleHidden}
            >
              {hidden ? <EyeOff size={17} /> : <Eye size={17} />}
            </button>
          </div>
          <strong>{hidden ? '••••••' : cash(wealth)}</strong>
          <div className="portfolio-stats">
            {stats.map((v, i) => (
              <div key={v.name}>
                <span>
                  <v.icon size={15} />
                  {v.name}
                </span>
                <b className={hidden || i < 2 || profit === 0 ? '' : profit > 0 ? 'up' : 'down'}>
                  {hidden ? '••••' : v.amount}
                </b>
              </div>
            ))}
          </div>
        </div>
        <div className="equity-curve">
          <div className="row">
            <b>{t('资产变化', 'Equity history')}</b>
            <Tabs
              pills
              items={{ '1D': '1D', '1W': '1W', '1M': '1M', ALL: 'ALL' }}
              active={period}
              onChange={setPeriod}
            />
          </div>
          {hidden ? (
            <div className="empty">
              <EyeOff />
              {t('金额已隐藏', 'Figures hidden')}
            </div>
          ) : (
            <Series points={points} aria={t('资产变化', 'Equity') + ' ' + cash(wealth)} />
          )}
        </div>
      </section>
      <section className="portfolio-table panel">
        <Tabs
          active={tab}
          onChange={setTab}
          items={{
            hold: t('当前持仓', 'Holdings') + ' (' + positions.length + ')',
            history: t('历史交易', 'History'),
            settled: t('已结算', 'Settled') + ' (' + settled.length + ')',
            favorites: t('收藏市场', 'Saved') + ' (' + favorites.length + ')',
          }}
        />
        {tab === 'hold' &&
          (positions.length ? (
            <div className="table-wrap">
              <table className="holdings">
                <thead>
                  <tr>
                    <th>{t('市场', 'Market')}</th>
                    <th>{t('方向', 'Side')}</th>
                    <th>{t('份额', 'Shares')}</th>
                    <th>{t('均价 / 现价', 'Avg / Last')}</th>
                    <th>{t('持仓价值', 'Value')}</th>
                    <th>{t('浮动盈亏', 'Open P&L')}</th>
                    <th>{t('操作', 'Action')}</th>
                  </tr>
                </thead>
                <tbody>
                  {positions.map((p) => {
                    const m = idMap.get(p.market)!,
                      mark = quote(m, p.option, now, p.side),
                      value = stockValue(p, m, now),
                      pnl = value - p.cost
                    return (
                      <tr key={p.market + p.option + p.side}>
                        <td>
                          <MarketLink m={m} option={p.option} side={p.side} />
                        </td>
                        <td>
                          <span className={'tag ' + (p.side === 'YES' ? 'positive' : 'negative')}>
                            {p.side}
                          </span>
                        </td>
                        <td data-label={t('份额', 'Shares')}>
                          {hidden ? '••••' : number(p.lots / LOT, 4)}
                        </td>
                        <td data-label={t('均价 / 现价', 'Avg / Last')}>
                          {hidden ? '••••' : number(p.cost / p.lots) + '¢'} / {mark}¢
                        </td>
                        <td data-label={t('持仓价值', 'Value')}>{hidden ? '••••' : cash(value)}</td>
                        <td
                          data-label={t('浮动盈亏', 'Open P&L')}
                          className={hidden ? '' : pnl > 0 ? 'up' : pnl < 0 ? 'down' : ''}
                        >
                          {hidden ? (
                            '••••'
                          ) : (
                            <>
                              {sign(pnl)}
                              {cash(pnl)}{' '}
                              <span className="text-xs">({number((pnl / p.cost) * 100)}%)</span>
                            </>
                          )}
                        </td>
                        <td>
                          {status(m, now) === 'open' ? (
                            <Button size="sm" variant="outline" asChild>
                              <Link href={marketPath(m, p.option, p.side, true)}>
                                {t('卖出', 'Sell')}
                              </Link>
                            </Button>
                          ) : (
                            <StateBadge m={m} />
                          )}
                        </td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            none(t('暂无持仓', 'No positions yet'))
          ))}
        {tab === 'history' &&
          (entries.length ? (
            <>
              <div className="journal-heading row">
                <span className="muted inline-flex gap-2 items-center">
                  <History size={16} />
                  {entries.length} {t('笔记录', 'records')}
                </span>
                <Button variant="ghost" size="sm" onClick={() => exportJournal(entries)}>
                  <Download /> CSV
                </Button>
              </div>
              <Journal rows={entries.slice().reverse()} names={names} idMap={idMap} lang={lang} />
            </>
          ) : (
            none(t('暂无交易记录', 'No trades yet'))
          ))}
        {tab === 'settled' &&
          (settled.length ? (
            <Journal rows={settled} names={names} idMap={idMap} lang={lang} settled />
          ) : (
            none(t('暂无已结算市场', 'No resolved positions yet'))
          ))}
        {tab === 'favorites' &&
          (favorites.length ? (
            <div className="market-grid py-5">
              {favorites.map((m) => (
                <MarketCard key={m.id} m={m} />
              ))}
            </div>
          ) : (
            none(t('还没有收藏市场', 'No saved markets yet'))
          ))}
      </section>
      <p className="helper mt-5">
        {t(
          '资产按最新模拟报价计价。初始积分为 10,000，收益包含已实现和未实现盈亏。',
          'Values use current simulated quotes. Returns include realized and unrealized P&L on 10,000 starting credits.',
        )}
      </p>
    </>
  )
}
function Journal({
  rows,
  names,
  idMap,
  lang,
  settled = false,
}: {
  rows: Entry[]
  names: Record<string, string>
  idMap: Map<string, Market>
  lang: 'zh' | 'en'
  settled?: boolean
}) {
  const { t, hidden } = useX()
  return (
    <div className="table-wrap">
      <table className="journal">
        <thead>
          <tr>
            <th>{t('市场', 'Market')}</th>
            <th>{t('方向', 'Side')}</th>
            <th>{t('价格', 'Price')}</th>
            <th>{t('份额', 'Shares')}</th>
            <th>{settled ? t('结算金额', 'Payout') : t('金额', 'Amount')}</th>
            <th>{t('已实现盈亏', 'Realized P&L')}</th>
            <th>{t('时间', 'Time')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}>
              <td>
                <MarketLink m={idMap.get(r.market)!} option={r.option} side={r.side} />
              </td>
              <td>
                {names[r.type]} <b className={r.side === 'YES' ? 'up' : 'down'}>{r.side}</b>
              </td>
              <td data-label={t('价格', 'Price')}>{r.price}¢</td>
              <td data-label={t('份额', 'Shares')}>{hidden ? '••••' : number(r.lots / LOT, 4)}</td>
              <td data-label={t('金额', 'Amount')}>{hidden ? '••••' : number(r.amount / UNIT, 6, 2)}</td>
              <td
                data-label={t('已实现盈亏', 'Realized P&L')}
                className={hidden ? '' : r.realized > 0 ? 'up' : r.realized < 0 ? 'down' : ''}
              >
                {hidden ? '••••' : r.type === 'buy' ? '—' : sign(r.realized) + cash(r.realized)}
              </td>
              <td data-label={t('时间', 'Time')} className="muted">
                {date(r.time, lang, true)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
