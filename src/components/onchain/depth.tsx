'use client'
import { useMemo, useState } from 'react'
import { ChartSpline } from 'lucide-react'
import type { Market } from '@/web3/chain'
import { afterTradeBps, avgCents, curveQuote } from '@/web3/pricing'
import { useX } from '../exchange'
import { count, pct, px, useDesk } from './shared'

// Each point is one hypothetical buy, evaluated against the SAME reserves.
// No random history, no cumulative fills and no RPC calls on pointer movement.
function point(yesReserve: bigint, noReserve: bigint, yesBps: bigint, x: number) {
  if (!x) return { price: yesBps, amount: 0n }
  const yes = x > 0,
    qty = BigInt(Math.abs(x)),
    pool = { yesReserve, noReserve }
  const amount = curveQuote(pool, yes, true, qty)
  if (!amount) return undefined
  return { price: afterTradeBps(pool, yes, true, qty, amount), amount }
}

export function Depth({ market: m }: { market: Market }) {
  const { t } = useX(),
    { stale, pick, busy } = useDesk()
  const [cursor, set] = useState(1000)
  const { yesReserve, noReserve, yesBps } = m
  const graph = useMemo(() => {
    const pts = Array.from({ length: 101 }, (_, i) =>
      point(yesReserve, noReserve, yesBps, (i - 50) * 200),
    )
    if (pts.some((p) => !p)) return null
    const top = Math.min(10000, Math.max(Number(pts[100]!.price) + 200, Number(yesBps) + 500))
    const bottom = Math.max(0, Math.min(Number(pts[0]!.price) - 200, Number(yesBps) - 500))
    const at = (price: bigint) => 100 - ((Number(price) - bottom) * 100) / (top - bottom)
    const path = pts.map((p, i) => i * 6 + ',' + at(p!.price).toFixed(3))
    return { at, top, bottom, no: path.slice(0, 51).join(' '), yes: path.slice(50).join(' ') }
  }, [yesReserve, noReserve, yesBps])
  const projected = point(yesReserve, noReserve, yesBps, cursor)
  if (!graph || !projected) return null
  const shares = BigInt(Math.abs(cursor))
  const side = cursor > 0 ? 'YES' : 'NO'
  const text =
    shares > 0n ? t('买入 ', 'Buy ') + count(shares) + ' ' + side : t('当前储备', 'Current pool')
  const x = (cursor + 10000) / 200,
    y = graph.at(projected.price)
  return (
    <section className="panel chain-depth">
      <div className="row">
        <h2>
          <ChartSpline size={18} />
          {t('买入价格影响', 'Buy price impact')}
        </h2>
        <span>
          {t('成交后 YES 概率', 'YES after trade')} <b>{pct(projected.price)}</b>
        </span>
      </div>
      <div className="depth-plot">
        <div className="depth-axis" aria-hidden="true">
          <span>{pct(BigInt(graph.top))}</span>
          <span>{pct(BigInt(graph.bottom))}</span>
        </div>
        <div className="depth-line">
          <svg
            viewBox="0 0 600 100"
            width="100%"
            height="100%"
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <g fill="none" stroke="var(--line)" strokeWidth="1" vectorEffect="non-scaling-stroke">
              {[0, 50, 100].map((n) => (
                <line key={n} x1={0} x2={600} y1={n} y2={n} />
              ))}
              <line x1={300} x2={300} y1={0} y2={100} strokeDasharray="4 5" />
            </g>
            <polyline
              points={graph.no}
              stroke="var(--red)"
              fill="none"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
            <polyline
              points={graph.yes}
              stroke="var(--green)"
              fill="none"
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
          <span className="depth-guide" aria-hidden="true" style={{ left: x + '%' }} />
          <i aria-hidden="true" style={{ left: x + '%', top: y + '%' }} />
          <input
            type="range"
            min="-10000"
            max="10000"
            step="50"
            value={cursor}
            onChange={(e) => set(Number(e.target.value))}
            aria-label={t('拖动预估买入对价格的影响', 'Drag to preview price impact')}
            aria-valuetext={text + ' · YES ' + pct(projected.price)}
          />
          <div className="depth-labels">
            <span className="down">10,000 NO</span>
            <span>
              {t('当前', 'Spot')} {pct(yesBps)}
            </span>
            <span className="up">10,000 YES</span>
          </div>
        </div>
      </div>
      <div className="depth-output">
        <span>
          <strong>{text}</strong>
          <small>
            {shares > 0n
              ? t('均价 ', 'Avg. ') +
                px(avgCents(projected.amount, shares)) +
                '¢ · ' +
                px(projected.amount) +
                ' PX'
              : t('左右拖动选择买入份额', 'Drag to choose an order size')}
          </small>
        </span>
        <button
          className="chain-link"
          disabled={stale || busy || !shares}
          onClick={() => {
            pick(m.id, cursor > 0, false, String(shares))
            requestAnimationFrame(() =>
              document
                .querySelector<HTMLInputElement>('#chain-shares')
                ?.focus({ preventScroll: innerWidth <= 830 }),
            )
          }}
        >
          {t('填入订单', 'Use in ticket')}
        </button>
      </div>
      <p>
        {t(
          '拖动曲线查看不同买入量对池内报价的影响。预估使用当前区块的储备，订单仍需单独确认。',
          'Drag to preview how a single buy changes the pool price at this block. Confirm separately in the ticket.',
        )}
      </p>
    </section>
  )
}
