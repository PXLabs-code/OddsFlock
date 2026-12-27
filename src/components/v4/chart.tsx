import { useId, useState, type PointerEvent } from 'react'
import type { DetailData } from '@/v4/types'
import { money, tone, utc } from './format'
import { useDesk } from './navigation'

type Points = NonNullable<DetailData['points']>

// Plot the cumulative values at the reported timestamps, independent of the period ranking.
function series(data: Points) {
  const values = data.map((point) => point.pnlMicro)
  const min = Math.min(...values),
    max = Math.max(...values)
  const start = data[0]?.at,
    end = data.at(-1)?.at ?? 0
  const coordinates = values.map((value, i) => ({
    x: end === start ? 50 : (100 * (data[i].at - start)) / (end - start),
    y: max === min ? 50 : 90 - (80 * (value - min)) / (max - min),
    value,
    at: data[i].at,
  }))
  const path = coordinates
    .map(({ x, y }, i) => (i ? 'L' : 'M') + x.toFixed(2) + ' ' + y.toFixed(2))
    .join(' ')
  return { coordinates, path, min, max }
}

export function Chart({ data, paper = false }: { data: Points; paper?: boolean }) {
  const id = useId()
  const { t } = useDesk()
  const { coordinates: points, path, min, max } = series(data)
  const [hover, setHover] = useState<number | null>(null)
  if (!points.length)
    return <p className="of-muted">{t('暂无观测记录。', 'No observations for this period.')}</p>
  const last = points.length - 1
  const current = points[Math.min(hover ?? last, last)]
  const label = paper
    ? t('模拟已实现盈亏', 'Realized paper PnL')
    : t('累计已实现盈亏', 'Cumulative realized PnL')
  const value = money(current.value, true) + (paper ? t(' 虚拟美元', ' virtual USD') : ' USDC')
  if (!last)
    return (
      <p>
        {utc(current.at, true)} · {value}
      </p>
    )
  const intraday = points[last].at - points[0].at <= 86400
  const axis = (at: number) => (intraday ? utc(at, true).slice(5, 16) : utc(at))
  function inspect(e: PointerEvent<HTMLDivElement>) {
    const box = e.currentTarget.getBoundingClientRect()
    const x = ((e.clientX - box.left) / box.width) * 100
    setHover(
      points.reduce(
        (nearest, p, i) => (Math.abs(p.x - x) < Math.abs(points[nearest].x - x) ? i : nearest),
        0,
      ),
    )
  }
  return (
    <div className="of-chart">
      <div className="of-chart-readout">
        <span>{label}</span>
        <output>
          {utc(current.at, true)} · <span className={tone(current.value)}>{value}</span>
        </output>
      </div>
      <div
        className="of-chart-plot"
        role="slider"
        tabIndex={0}
        aria-label={label + ' · ' + t('左右方向键逐点查看', 'Use arrow keys to inspect each point')}
        aria-valuemin={0}
        aria-valuemax={last}
        aria-valuenow={Math.min(hover ?? last, last)}
        aria-valuetext={utc(current.at, true) + ' ' + value}
        onPointerDown={inspect}
        onPointerMove={inspect}
        onPointerLeave={(e) => {
          if (e.pointerType !== 'touch') setHover(null)
        }}
        onKeyDown={(e) => {
          const step =
            e.key === 'ArrowLeft' || e.key === 'ArrowDown'
              ? -1
              : e.key === 'ArrowRight' || e.key === 'ArrowUp'
                ? 1
                : 0
          if (step || e.key === 'Home' || e.key === 'End') {
            e.preventDefault()
            setHover(
              step ? Math.max(0, Math.min(last, (hover ?? last) + step)) : e.key === 'Home' ? 0 : last,
            )
          }
        }}
        onBlur={() => setHover(null)}
      >
        <svg viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">
          <defs>
            <linearGradient id={id} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" stopColor="currentColor" stopOpacity=".28" />
              <stop offset="1" stopColor="currentColor" stopOpacity="0" />
            </linearGradient>
          </defs>
          {[10, 50, 90].map((y) => (
            <path
              key={y}
              d={'M0 ' + y + 'H100'}
              fill="none"
              stroke="currentColor"
              strokeOpacity=".3"
              vectorEffect="non-scaling-stroke"
              strokeDasharray="3 4"
            />
          ))}
          <path d={path + ' L100 100H0Z'} fill={'url(#' + id + ')'} />
          <path
            d={path}
            fill="none"
            stroke="currentColor"
            strokeWidth="2.5"
            vectorEffect="non-scaling-stroke"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          {hover !== null && (
            <path
              d={'M' + current.x + ' 0V100'}
              stroke="currentColor"
              strokeOpacity=".6"
              vectorEffect="non-scaling-stroke"
              strokeDasharray="3 3"
            />
          )}
        </svg>
        {min !== max && (
          <div className="of-scale" aria-hidden="true">
            <span>{money(max)}</span>
            <span>{money(min)}</span>
          </div>
        )}
        <i style={{ left: current.x + '%', top: current.y + '%' }} />
      </div>
      <div className="of-chart-axis">
        <span>{axis(points[0].at)}</span>
        {last > 1 && !intraday && <span>{axis(points[Math.floor(last / 2)].at)}</span>}
        <span>{axis(points[last].at)}</span>
      </div>
    </div>
  )
}
