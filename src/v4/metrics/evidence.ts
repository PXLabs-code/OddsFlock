import { toMicro, type ClosedRow } from './index'

export type ClosedSummary = {
  profitable: number
  losing: number
  flat: number
  winRateBps: number
  worstMicro: number
  bestMicro: number
  activeDays: number
}
export type Coverage = {
  asOf: number
  checked: number
  missingCost: number
  complete: boolean
  summary: ClosedSummary | null
}

// Called only for validated in-window rows. Zero outcomes are included in
// the denominator. A missing acquisition cost blocks ROI, not observed PnL.
export function coverage(rows: readonly ClosedRow[], asOf: number, complete: boolean): Coverage {
  const missingCost = rows.filter((r) => !r.avg_price || !r.total_size).length
  const result: Coverage = { asOf, checked: rows.length, missingCost, complete, summary: null }
  if (!complete || !rows.length) return result
  let profitable = 0,
    losing = 0
  let worst = Infinity,
    best = -Infinity
  const days = new Set<number>()
  for (const row of rows) {
    if (row.realized_pnl > 0) profitable++
    if (row.realized_pnl < 0) losing++
    worst = Math.min(worst, row.realized_pnl)
    best = Math.max(best, row.realized_pnl)
    days.add(Math.floor(row.last_event_at / 86400))
  }
  result.summary = {
    profitable,
    losing,
    flat: rows.length - profitable - losing,
    winRateBps: Math.round((profitable * 10000) / rows.length),
    worstMicro: toMicro(worst),
    bestMicro: toMicro(best),
    activeDays: days.size,
  }
  return result
}

export type PnlPoint = { at: number; pnlMicro: number }
export type Drawdown = { peakAt: number; troughAt: number; declineMicro: number; observations: number }

// A dollar decline between two observed cumulative PnL values. This is not
// a percentage drawdown of equity: cash flows and open losses are unknown.
export function realizedDrawdown(points: readonly PnlPoint[] | null): Drawdown | null {
  if (!points || points.length < 2) return null
  let high = points[0]
  let last = 0
  const result = { peakAt: high.at, troughAt: high.at, declineMicro: 0, observations: points.length }
  for (const point of points) {
    if (!Number.isSafeInteger(point.at) || point.at <= last || !Number.isSafeInteger(point.pnlMicro))
      return null
    last = point.at
    if (point.pnlMicro > high.pnlMicro) high = point
    const decline = high.pnlMicro - point.pnlMicro
    if (!Number.isSafeInteger(decline)) return null
    if (decline > result.declineMicro) {
      result.peakAt = high.at
      result.troughAt = point.at
      result.declineMicro = decline
    }
  }
  return result
}
