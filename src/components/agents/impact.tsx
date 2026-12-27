'use client'
import { useMemo, useState } from 'react'
import { ChartSpline, Info } from 'lucide-react'
import { UNIT, SEED, curveQuote, afterTradeBps } from '@/eth/pricing'
import type { MarketView } from '@/agents/markets'
import type { SimulationResult } from '@/agents/simulate'
import type { Side } from '@/agents/protocol'
import { language } from './common'
import { number, percent, price, compact, products } from './products'

type ImpactProps = {
  market?: MarketView
  shares: number
  side: Side
  buy: boolean
  setShares: (qty: number) => void
  en: boolean
  paper: boolean
  previous?: SimulationResult
  offline: boolean
}
function impact(
  pool: { yesReserve: bigint; noReserve: bigint },
  yes: boolean,
  buy: boolean,
  qty: number,
  start: number,
) {
  if (!qty) return { yes: start, amount: 0n, qty }
  const q = BigInt(qty)
  const amount = curveQuote(pool, yes, buy, q)
  if (!amount) return undefined
  return { yes: Number(afterTradeBps(pool, yes, buy, q, amount)), amount, qty }
}
export function Impact({
  market,
  shares,
  side,
  buy,
  setShares,
  en,
  paper,
  offline,
  previous,
}: ImpactProps) {
  const t = language(en)
  const [cursor, hover] = useState<number>()
  const reserves = paper ? undefined : market?.reserves
  const initial = paper ? (previous?.yesBps ?? 5000) : (market?.yesBps ?? 5000)
  const yes = side === 'YES'
  const chart = useMemo(() => {
    const pool = {
      yesReserve: BigInt(reserves?.yesWei ?? SEED),
      noReserve: BigInt(reserves?.noWei ?? SEED),
    }
    if (previous) {
      const reserve = SEED + BigInt(previous.netCostWei)
      pool.yesReserve = reserve - BigInt(previous.yesShares) * UNIT
      pool.noReserve = reserve - BigInt(previous.noShares) * UNIT
    }
    const values = Array.from({ length: 101 }, (_, i) => impact(pool, yes, buy, i * 100, initial)).filter(
      (v) => !!v,
    )
    if (values.length < 2) return
    const diff = Math.max(...values.map((v) => Math.abs(5000 - v.yes)))
    const half = Math.max(1000, Math.min(5000, Math.ceil((diff + 160) / 500) * 500))
    const y = (n: number) => 50 - (50 * (n - 5000)) / half
    const path = (primary: boolean) =>
      values.map(({ yes: p, qty }) => qty / 100 + ',' + y(primary ? p : 10000 - p).toFixed(3)).join(' ')
    return { y, pool, half, points: [path(true), path(false)], last: values.at(-1)!.qty / 100 }
  }, [reserves, yes, buy, initial, previous])
  const selected = cursor ?? shares
  const p = chart ? impact(chart.pool, yes, buy, selected, initial) : undefined
  const change = (qty: number) => setShares(Math.min(10000, Math.max(1, qty)))
  const qtyAt = (e: React.PointerEvent<HTMLDivElement>) => {
    const bounds = e.currentTarget.getBoundingClientRect()
    return Math.max(
      1,
      Math.min(10000, Math.round((100 * (e.clientX - bounds.left)) / bounds.width) * 100),
    )
  }
  const visible = paper || (!offline && market?.status === 'open')
  const title = paper
    ? t('模拟资金池', 'Paper pool')
    : market
      ? '#' + market.marketId + ' · ' + products[market.kind - 1].metric[+en]
      : t('等待区块', 'Awaiting block')
  return (
    <section className="ax-pane ax-impact" aria-labelledby="impact-title">
      <div className="ax-section-title">
        <h2 id="impact-title">
          <ChartSpline size={20} />
          {t('价格影响', 'Price impact')}
        </h2>
        <span className="ax-secondary-label">{title}</span>
      </div>
      {visible && chart ? (
        <>
          <div className="ax-readout">
            <div className="ax-legends">
              <span>
                YES <strong className="ax-ok">{p ? percent(p.yes) : '—'}</strong>
              </span>
              <span>
                NO <strong className="ax-bad">{p ? percent(10000 - p.yes) : '—'}</strong>
              </span>
            </div>
            <p>
              {buy ? t('买入', 'Buy') : t('卖出', 'Sell')}{' '}
              <b>
                {number(selected)} {side}
              </b>
            </p>
          </div>
          <div className="ax-plot">
            <div className="ax-plot-grid" aria-hidden="true">
              {[0, 1, 2, 3, 4].map((i) => (
                <div key={i} style={{ top: 25 * i + '%' }}>
                  <span>{percent(5000 + (chart.half * (2 - i)) / 2)}</span>
                </div>
              ))}
              <svg viewBox="0 0 100 100" width="100%" height="100%" preserveAspectRatio="none">
                {chart.points.map((d, i) => (
                  <g key={i} className={i ? 'ax-stroke-no' : 'ax-stroke-yes'}>
                    <polygon
                      points={'0,50 ' + d + ' ' + chart.last + ',50'}
                      fill="currentColor"
                      opacity={0.075}
                    />
                    <polyline
                      points={d}
                      fill="none"
                      vectorEffect="non-scaling-stroke"
                      stroke="currentColor"
                      strokeWidth="2.65"
                      strokeLinejoin="round"
                      strokeLinecap="round"
                    />
                  </g>
                ))}
              </svg>
              {p && (
                <>
                  <i className="ax-crosshair" style={{ left: selected / 100 + '%' }} />
                  <i
                    className="ax-pin ax-stroke-yes"
                    style={{ left: selected / 100 + '%', top: chart.y(p.yes) + '%' }}
                  />
                  <i
                    className="ax-pin ax-stroke-no"
                    style={{ left: selected / 100 + '%', top: chart.y(10000 - p.yes) + '%' }}
                  />
                </>
              )}
              <div className="ax-plot-x">
                {[0, 2500, 5000, 7500, 10000].map((n) => (
                  <span key={n}>{number(n)}</span>
                ))}
              </div>
            </div>
            <div
              className="ax-scrub"
              role="slider"
              tabIndex={0}
              aria-label={t('按份额查看交易后的概率', 'Preview post-trade probability by shares')}
              aria-valuemin={1}
              aria-valuemax={10000}
              aria-valuenow={shares}
              aria-valuetext={number(shares) + t(' 份', ' shares') + ' ' + side}
              onPointerDown={(e) => {
                if (e.button !== 0) return
                e.currentTarget.setPointerCapture(e.pointerId)
                hover(undefined)
                change(qtyAt(e))
              }}
              onPointerMove={(e) => {
                if (e.currentTarget.hasPointerCapture(e.pointerId)) change(qtyAt(e))
                else if (e.pointerType === 'mouse') hover(qtyAt(e))
              }}
              onPointerLeave={() => hover(undefined)}
              onPointerCancel={() => hover(undefined)}
              onKeyDown={(e) => {
                const keys: Record<string, number> = {
                  Home: 1,
                  End: 10000,
                  ArrowRight: shares + 100,
                  ArrowLeft: shares - 100,
                  ArrowDown: shares - 100,
                  ArrowUp: shares + 100,
                  PageUp: shares + 1000,
                  PageDown: shares - 1000,
                }
                if (Object.hasOwn(keys, e.key)) {
                  e.preventDefault()
                  hover(undefined)
                  change(keys[e.key])
                }
              }}
            />
          </div>
          <div className="ax-impact-note">
            <span>
              <Info size={14} />
              {paper
                ? t('基于回放持仓的单笔估算', 'One trade against the replay pool')
                : t('同一区块的单笔估算', 'Single-trade estimate at this block')}
            </span>
            <b title={p ? price(p.amount) + ' ETH' : undefined}>
              {p ? compact(p.amount, 9) + ' ETH' : '—'}
            </b>
          </div>
        </>
      ) : (
        <div className="ax-noimpact">
          <ChartSpline size={34} />
          {offline
            ? t('实时曲线暂不可用', 'Live curve unavailable')
            : market
              ? t('本轮已停止交易', 'Trading is closed for this round')
              : t('正在读取链上储备', 'Reading pool reserves')}
        </div>
      )}
    </section>
  )
}
