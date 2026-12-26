'use client'
import { useId } from 'react'
import {
  Area,
  AreaChart,
  CartesianGrid,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  ReferenceLine,
  ReferenceDot,
} from 'recharts'
import { useX } from './exchange'
import { date, number } from '@/lib/utils'
import { DAY } from '@domain/model'
export type Sample = { time: number; value: number }
export function Series({
  points,
  probability = false,
  aria,
}: {
  points: Sample[]
  probability?: boolean
  aria: string
}) {
  const id = useId().replace(/[^a-z0-9]/gi, '')
  const { lang } = useX()
  const first = points[0],
    last = points[points.length - 1]
  const lo = Math.min(...points.map((p) => p.value)),
    hi = Math.max(...points.map((p) => p.value))
  const step = probability
    ? Math.max(1, Math.ceil((hi - lo + 1) / 4))
    : Math.max(0.01, (hi - lo || 10) / 4)
  const low = probability ? Math.max(Math.floor(lo - step * 0.8), 0) : Math.max(0, lo - step)
  const high = probability ? Math.min(100, Math.ceil(hi + step * 0.8)) : hi + step
  const ticks = Array.from({ length: 5 }, (_, i) =>
    probability ? Math.round(low + ((high - low) * i) / 4) : low + ((high - low) * i) / 4,
  )
  const color = 'var(--blue)'
  const formatX = (ts: number) =>
    new Date(ts).toLocaleString(
      lang === 'zh' ? 'zh-CN' : 'en-US',
      last.time - first.time <= DAY
        ? { hour: '2-digit', minute: '2-digit', hour12: false }
        : { month: 'short', day: 'numeric' },
    )
  const formatY = (y: number) => (probability ? number(y, 0) + '%' : number(y, high - low < 10 ? 2 : 0))
  return (
    <div className="chart-area" role="img" aria-label={aria}>
      <ResponsiveContainer width="100%" height="100%" minWidth={1} minHeight={1}>
        <AreaChart data={points} margin={{ top: 14, right: 6, left: 8, bottom: 0 }}>
          <defs>
            <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
              <stop stopColor={color} stopOpacity={0.14} />
              <stop offset="1" stopColor={color} stopOpacity={0.01} />
            </linearGradient>
          </defs>
          <CartesianGrid
            vertical={false}
            stroke="var(--darkline)"
            strokeDasharray="3 5"
            strokeOpacity={0.8}
          />
          <XAxis
            type="number"
            dataKey="time"
            domain={[first.time, last.time]}
            ticks={Array.from({ length: 7 }, (_, i) =>
              Math.round(first.time + ((last.time - first.time) * i) / 6),
            )}
            tickFormatter={formatX}
            axisLine={false}
            tickLine={false}
            tickMargin={11}
            minTickGap={24}
            height={34}
            tick={{ fill: 'var(--muted)', fontSize: 11 }}
          />
          <YAxis
            type="number"
            domain={[low, high]}
            ticks={ticks}
            tickFormatter={formatY}
            orientation="right"
            axisLine={false}
            tickLine={false}
            tickMargin={10}
            width={probability ? 47 : 74}
            tick={{ fill: 'var(--muted)', fontSize: 11 }}
          />
          <Tooltip
            cursor={{ stroke: 'var(--hint)', strokeDasharray: '3 3' }}
            isAnimationActive={false}
            content={({ active, payload }) => {
              const p = payload?.[0]?.payload as Sample | undefined
              return active && p ? (
                <div className="chart-tooltip">
                  <small>{date(p.time, lang, true)}</small>
                  <b>{probability ? p.value + '%' : number(p.value, 2, 2)}</b>
                </div>
              ) : null
            }}
          />
          <ReferenceLine y={last.value} stroke={color} strokeOpacity={0.35} strokeDasharray="4 5" />
          <Area
            type="linear"
            dataKey="value"
            stroke={color}
            strokeWidth={2.2}
            fill={'url(#' + id + ')'}
            isAnimationActive={false}
            dot={false}
            activeDot={{ r: 5, stroke: 'var(--panel)', strokeWidth: 2, fill: color }}
          />
          <ReferenceDot
            x={last.time}
            y={last.value}
            r={4.5}
            fill={color}
            stroke="var(--panel)"
            strokeWidth={1.5}
          />
        </AreaChart>
      </ResponsiveContainer>
    </div>
  )
}
