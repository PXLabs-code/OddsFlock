'use client'
import { useState } from 'react'
import { Trophy, Medal, ArrowDown, ChartNoAxesCombined } from 'lucide-react'
import { useX } from '@/components/exchange'
import { Tabs, Avatar } from '@/components/common'
import { random, UNIT, START, seedFor } from '@domain/model'
import { cash, sign, number, cn } from '@/lib/utils'
import { totals, equity } from '@domain/engine'

const traders = [
  'DeltaFox',
  '老船长',
  'QuantAlice',
  '蓝鲸研究员',
  'Vega',
  'Night Owl',
  '晨星',
  'Aria Chen',
  '0xAtlas',
  '山海',
  'Theo',
  'LunaWave',
  '晴川',
  'Maxwell',
  'Amber',
  '小熊交易员',
  'Meridian',
  'Northstar',
  'Satoshi S.',
  'Nova Lane',
]
const example = traders.map((name, i) => {
  const seed = seedFor(name)
  const gains = [420, 1300, 3600, 8600].map(
    (n, j) => Math.round((random(seed + j * 389) - 0.19) * n * 100) * 10000,
  )
  return {
    name,
    user: 'sample-' + i,
    gains,
    volume: Math.round((random(seed + 789) + 0.07) * 186000 * UNIT),
  }
})
export default function Rankings() {
  const { t, now, data, hidden } = useX(),
    [period, pick] = useState('1')
  const byVolume = period === '4',
    index = byVolume ? 3 : Number(period)
  const { entries, wealth } = totals(data, now)
  const names = [
    t('今日收益', 'Day'),
    t('本周收益', 'Week'),
    t('本月收益', 'Month'),
    t('历史总收益', 'All time'),
    t('交易量', 'Volume'),
  ]
  const real = data.ranks.map((row) =>
    row.user === data.me.id
      ? {
          ...row,
          gains: row.gains.map((v) => v + wealth - equity(entries, data.markets, data.serverTime)),
        }
      : row,
  )
  const ranks = example
    .concat(real)
    .sort((a, b) => (byVolume ? b.volume - a.volume : b.gains[index] - a.gains[index]))
  const myRank = ranks.findIndex((u) => u.user === data.me.id)
  const displayed = (row: (typeof ranks)[number]) => row.gains[index]
  const rate = (row: (typeof ranks)[number]) =>
    (displayed(row) / Math.max(1, START + row.gains[3] - displayed(row))) * 100
  return (
    <div className="rankings">
      <div className="page-heading">
        <h1>{t('交易排行榜', 'Leaderboard')}</h1>
        <span className="demo-label">{t('模拟交易 · UTC 时区', 'Simulated · UTC')}</span>
      </div>
      <section className="panel ranks">
        <Tabs items={Object.fromEntries(names.map((n, i) => [i, n]))} active={period} onChange={pick} />
        {myRank !== -1 && (
          <div className="rank-summary">
            <div className="you">
              <Avatar name={data.me.name} size={46} own />
              <div>
                <h3>{data.me.name}</h3>
                <p className="helper">{t('我的排名', 'My rank')}</p>
              </div>
            </div>
            <div className="rank-num">
              <Trophy size={19} />#{myRank + 1}
            </div>
            <div className="rank-revenue">
              <span>{names[Number(period)]}</span>
              <b>
                {hidden
                  ? '••••'
                  : byVolume
                    ? cash(ranks[myRank].volume)
                    : sign(displayed(ranks[myRank])) + cash(displayed(ranks[myRank]))}
              </b>
            </div>
            <div className="rank-revenue">
              <span>{t('收益率', 'Return')}</span>
              <b>
                {hidden ? '••••' : sign(rate(ranks[myRank])) + number(rate(ranks[myRank]), 2, 2) + '%'}
              </b>
            </div>
          </div>
        )}
        <div className="table-wrap">
          <table className={cn('rank-table', byVolume && 'by-volume')}>
            <thead>
              <tr>
                <th>{t('排名', 'Rank')}</th>
                <th>{t('交易者', 'Trader')}</th>
                <th className={!byVolume ? 'blue' : ''}>
                  {t('收益', 'Profit')}
                  {!byVolume && <ArrowDown size={13} />}
                </th>
                <th>{t('收益率', 'Return')}</th>
                <th className={cn('rank-volume', byVolume && 'blue')}>
                  {t('总交易量', 'Volume')}
                  {byVolume && <ArrowDown size={13} />}
                </th>
              </tr>
            </thead>
            <tbody>
              {ranks.map((u, i) => {
                const pnl = displayed(u),
                  own = u.user === data.me.id,
                  masked = own && hidden
                return (
                  <tr key={u.user} className={own ? 'mine' : ''}>
                    <td>
                      {i < 3 ? (
                        <span className={'medal place-' + i}>
                          <Medal size={22} strokeWidth={2.3} />
                          {i + 1}
                        </span>
                      ) : (
                        i + 1
                      )}
                    </td>
                    <td>
                      <div className="you">
                        <Avatar name={u.name} own={own} />
                        <b>{u.name}</b>
                        {own && <span className="state settled">{t('我', 'You')}</span>}
                      </div>
                    </td>
                    <td className={masked || pnl === 0 ? '' : pnl > 0 ? 'up' : 'down'}>
                      {masked ? '••••' : sign(pnl) + cash(pnl)}
                      <span className="vol-rate">
                        {masked ? '••••' : sign(pnl) + number(rate(u), 2, 2) + '%'}
                      </span>
                    </td>
                    <td className={masked || pnl === 0 ? '' : pnl > 0 ? 'up' : 'down'}>
                      {masked ? '••••' : sign(pnl) + number(rate(u), 2, 2) + '%'}
                    </td>
                    <td className="rank-volume">{masked ? '••••' : cash(u.volume)}</td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      </section>
      <p className="helper mt-4 inline-flex gap-2 items-center">
        <ChartNoAxesCombined size={15} />
        {t(
          '示例交易者与当前环境的模拟账户共同排名。交易量榜展示历史总收益，周期按 UTC 计算。',
          'Sample traders and demo accounts share these rankings. Volume shows lifetime P&L. Periods use UTC.',
        )}
      </p>
    </div>
  )
}
