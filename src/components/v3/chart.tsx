'use client'
import { useEffect, useId, useRef, useState } from 'react'
import { ArrowDownRight, ArrowUpRight, CalendarClock, ChevronDown, RefreshCw, Star } from 'lucide-react'
import type { PriceHistory } from '@/v3/history'
import type { V3Market } from '@/v3/types'
import { language, pathPrefix } from '../agents/common'
import { Coin, odds, px, usd, utc } from './format'

type Range = PriceHistory['range']
type Point = PriceHistory['points'][number]
const axisLabel = (v: number) =>
  (v / 1e8).toLocaleString('en-US', {
    maximumFractionDigits: v >= 1e12 ? 0 : v >= 1e10 ? 2 : v >= 1e8 ? 3 : 6,
  })
function Graph({
  points,
  range,
  target,
  en,
  onPoint,
}: {
  points: Point[]
  range: Range
  target: string
  en: boolean
  onPoint: (index: number | null) => void
}) {
  const frame = useRef<HTMLDivElement>(null)
  const gradient = useId().replace(/:/g, '')
  const [width, resize] = useState(700)
  const [active, focus] = useState<number | null>(null)
  const select = (i: number | null) => {
    focus(i)
    onPoint(i)
  }
  useEffect(() => {
    const el = frame.current!
    const observer = new ResizeObserver(([entry]) =>
      resize(Math.max(210, Math.floor(entry.contentRect.width))),
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  const t = language(en)
  const mobile = width < 480,
    h = mobile ? 180 : 202
  const limit = Number(target)
  const values = points.map((p) => Number(p.priceE8))
  const last = values.length - 1
  const lo = Math.min(...values),
    hi = Math.max(...values)
  const padding = Math.max((hi - lo) * 0.13, hi * 0.0001)
  const include = limit >= lo - padding * 3 && limit <= hi + padding * 3
  const floor = (include ? Math.min(limit, lo) : lo) - padding
  const ceil = (include ? Math.max(limit, hi) : hi) + padding
  const right = mobile ? 67 : 78
  const graphWidth = width - right - 5
  const height = h - 35
  const x = (index: number) => 5 + (index / last) * graphWidth
  const y = (price: number) => 10 + (height * (ceil - price)) / (ceil - floor)
  const path = values.map((v, i) => (i ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1)).join('')
  const date = (i: number) =>
    range === '1D' ? utc(points[i].time).slice(6) : utc(points[i].time).slice(0, 5).replace('-', '/')
  const ticks = mobile ? 3 : 5
  const at = active === null ? last : Math.min(active, last)
  return (
    <div
      ref={frame}
      className="vx-plot"
      role="slider"
      tabIndex={0}
      aria-label={t('美元现货收盘价，可用方向键查看', 'USD spot closes. Use the arrow keys to inspect.')}
      aria-valuemin={0}
      aria-valuemax={last}
      aria-valuenow={at}
      aria-valuetext={utc(points[at].time) + ' UTC ' + usd(points[at].priceE8)}
      onPointerMove={(event) => {
        const pos = event.clientX - event.currentTarget.getBoundingClientRect().left - 5
        select(Math.max(0, Math.min(last, Math.round((pos * last) / graphWidth))))
      }}
      onPointerLeave={() => select(null)}
      onPointerCancel={() => select(null)}
      onBlur={() => select(null)}
      onKeyDown={(event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End', 'Escape'].includes(event.key)) return
        event.preventDefault()
        select(
          event.key === 'Escape'
            ? null
            : event.key === 'Home'
              ? 0
              : event.key === 'End'
                ? last
                : Math.max(0, Math.min(last, at + (event.key === 'ArrowRight' ? 1 : -1))),
        )
      }}
    >
      <svg viewBox={'0 0 ' + width + ' ' + h} width="100%" height={h} aria-hidden="true">
        <defs>
          <linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="var(--blue)" stopOpacity=".14" />
            <stop offset="1" stopColor="var(--blue)" stopOpacity=".005" />
          </linearGradient>
        </defs>
        {Array.from({ length: 5 }, (_, i) => {
          const v = floor + ((ceil - floor) * i) / 4
          return (
            <g key={i}>
              <line x1="4" x2={x(last)} y1={y(v)} y2={y(v)} stroke="var(--line)" strokeDasharray="3 4" />
              <text x={width - 1} y={y(v) + 3} textAnchor="end">
                {axisLabel(v)}
              </text>
            </g>
          )
        })}
        {Array.from({ length: ticks }, (_, i) => {
          const k = Math.round((i * last) / (ticks - 1))
          return (
            <text key={i} x={x(k)} y={h - 3} textAnchor={i ? 'middle' : 'start'}>
              {date(k)}
            </text>
          )
        })}
        <path d={path + ' V' + (height + 10) + ' H5 Z'} fill={'url(#' + gradient + ')'} />
        {include && (
          <g>
            <line
              x1="4"
              x2={x(last)}
              y1={y(limit)}
              y2={y(limit)}
              stroke="var(--secondary)"
              strokeDasharray="5 4"
            />
            <rect x="5" y={y(limit) - 10} width={en ? 47 : 54} height="20" rx="4" fill="var(--soft)" />
            <text x="11" y={y(limit) + 4}>
              {t('目标价', 'Strike')}
            </text>
          </g>
        )}
        <path
          d={path}
          stroke="var(--blue)"
          vectorEffect="non-scaling-stroke"
          strokeWidth={mobile ? 1.8 : 2}
          strokeLinejoin="round"
          strokeLinecap="round"
          fill="none"
        />
        {active !== null && (
          <line
            x1={x(at)}
            x2={x(at)}
            y1={7}
            y2={height + 10}
            stroke="var(--hint)"
            strokeDasharray="3 3"
          />
        )}
        <circle cx={x(at)} cy={y(values[at])} r="8" fill="var(--blue)" fillOpacity=".14" />
        <circle
          cx={x(at)}
          cy={y(values[at])}
          r="4.5"
          fill="var(--blue)"
          stroke="var(--panel)"
          strokeWidth="2"
        />
      </svg>
    </div>
  )
}
function History({ asset, target, en }: { asset: string; target: string; en: boolean }) {
  const t = language(en)
  const [range, setRange] = useState<Range>('1D')
  const [data, set] = useState<PriceHistory>()
  const [failed, error] = useState(false)
  const [refresh, bump] = useState(0)
  const [point, hover] = useState<number | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      try {
        const result = await fetch(pathPrefix + '/api/v3/history/?asset=' + asset + '&range=' + range, {
          signal: AbortSignal.any([controller.signal, AbortSignal.timeout(11000)]),
          credentials: 'omit',
          redirect: 'error',
        })
        if (!result.ok) throw Error()
        const body: PriceHistory = await result.json()
        const venue =
          body.source === 'Coinbase Exchange'
            ? 'api.exchange.coinbase.com'
            : body.source === 'Bitstamp'
              ? 'www.bitstamp.net'
              : ''
        const link = new URL(body.url)
        if (
          !venue ||
          link.protocol !== 'https:' ||
          link.hostname !== venue ||
          body.range !== range ||
          body.asset !== asset ||
          !Array.isArray(body.points) ||
          body.points.length < 2 ||
          body.points.length > 200 ||
          body.points.some(
            (p, i) =>
              !/^\d{1,21}$/.test(p.priceE8) ||
              Number(p.priceE8) <= 0 ||
              !Number.isSafeInteger(p.time) ||
              p.time <= 0 ||
              p.time >= Date.now() / 1000 ||
              (i && p.time <= body.points[i - 1].time),
          )
        )
          throw Error()
        if (!controller.signal.aborted) {
          set(body)
          error(false)
        }
      } catch {
        if (!controller.signal.aborted) error(true)
      }
    }
    void load()
    const timer = setInterval(() => {
      if (!document.hidden) void load()
    }, 60_000)
    return () => {
      controller.abort()
      clearInterval(timer)
    }
  }, [asset, range, refresh])
  const series = data?.range === range && data.asset === asset ? data : null
  const points = series?.points
  const selected = points?.[point ?? points.length - 1]
  const delta = selected && points ? 100 * (Number(selected.priceE8) / Number(points[0].priceE8) - 1) : 0
  const Icon = delta < 0 ? ArrowDownRight : ArrowUpRight
  return (
    <div className="vx-chart">
      <div className="vx-between vx-ranges">
        <div>
          <div className="vx-caption">
            {t('美元现货', 'USD spot')} {selected && <span> · {utc(selected.time)} UTC</span>}
          </div>
          <div className="vx-spot">
            {selected ? usd(selected.priceE8, 2) : '—'}
            {selected && (
              <span className={delta < 0 ? 'vx-loss' : 'vx-win'}>
                <Icon size={15} />
                {Math.abs(delta).toFixed(2)}%
              </span>
            )}
          </div>
        </div>
        <div role="group" aria-label={t('走势图范围', 'Chart range')} className="vx-segments">
          {(['1D', '1W', '1M'] as const).map((r) => (
            <button
              key={r}
              aria-pressed={range === r}
              onClick={() => {
                setRange(r)
                hover(null)
                error(false)
              }}
            >
              {r}
            </button>
          ))}
        </div>
      </div>
      {series ? (
        <Graph key={range} en={en} range={range} points={series.points} target={target} onPoint={hover} />
      ) : (
        <div className="vx-chartwait">
          {failed ? (
            <button
              className="ax-secondary"
              onClick={() => {
                error(false)
                bump((n) => n + 1)
              }}
            >
              <RefreshCw size={15} />
              {t('重试现货行情', 'Retry spot feed')}
            </button>
          ) : (
            <div className="vx-loading" role="status">
              {t('正在读取交易所行情…', 'Loading exchange candles…')}
            </div>
          )}
        </div>
      )}
      {series && (
        <div className="vx-chart-foot">
          <a href={series.url} target="_blank" rel="noreferrer">
            {series.source} ↗
          </a>{' '}
          · {range === '1D' ? '15m' : range === '1W' ? '1h' : '6h'}{' '}
          {t('收盘价，仅供参考', 'closes · indicative')}
          {failed && t(' · 更新延迟', ' · delayed')}
        </div>
      )}
    </div>
  )
}
export function MarketChart({
  m,
  en,
  starred,
  toggle,
  browse,
}: {
  m: V3Market
  en: boolean
  starred: boolean
  toggle: () => void
  browse: () => void
}) {
  const t = language(en)
  return (
    <section className="vx-card vx-market" aria-label={t('价格市场', 'Price market')}>
      <div className="vx-market-top">
        <Coin asset={m.asset} size={42} />
        <div className="vx-title">
          <h1>
            <button
              type="button"
              onClick={browse}
              aria-label={
                t('选择其他市场', 'Select another market') + ' ' + m.asset + '/USD ≥ ' + usd(m.targetE8)
              }
            >
              {m.asset}/USD <span>≥</span> {usd(m.targetE8)}
              <ChevronDown size={20} />
            </button>
          </h1>
          <div className="vx-caption">
            <CalendarClock size={13} />
            {t('交易截止', 'Closes')} {utc(m.closesAt, true)} UTC <span>·</span> #{m.marketId}
          </div>
        </div>
        <button
          className="ax-icon vx-star"
          aria-label={t('收藏当前市场', 'Star this market')}
          aria-pressed={starred}
          onClick={toggle}
        >
          <Star size={19} fill={starred ? 'currentColor' : 'none'} />
        </button>
      </div>
      <History en={en} key={m.asset} asset={m.asset} target={m.targetE8} />
      <dl className="vx-metrics">
        {[
          [m.result ? t('结算结果', 'Outcome') : t('YES 概率', 'YES odds'), m.result || odds(m.yesBps)],
          [
            m.result ? t('结算价', 'Settlement') : t('NO 概率', 'NO odds'),
            m.result ? (m.observedAt ? usd(m.priceE8) : '—') : odds(m.noBps),
          ],
          [t('交易量', 'Volume'), px(m.volumeMicro)],
          [t('抵押量', 'Collateral'), px(m.collateralMicro)],
        ].map(([k, v], i) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd
              className={
                i > 1
                  ? ''
                  : i === 0
                    ? m.result === 'NO'
                      ? 'vx-loss'
                      : m.result === 'VOID'
                        ? ''
                        : 'vx-win'
                    : m.result
                      ? ''
                      : 'vx-loss'
              }
            >
              {v}
              {i > 1 && <small> pxUSDC</small>}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  )
}
