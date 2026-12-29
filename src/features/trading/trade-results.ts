import { mulFloor } from '@/lib/accounting'
import { isOpen, unit, type Fill, type Pending } from '@/types/model'
import { lineKey, observations } from './observations'

export type TradeResult = {
  action: string
  realized?: { pnl: number; cost: number }
  open?: { pnl: number | null; cost: number }
  missing?: boolean
}

// One outcome, newest first. Attribute sales FIFO to the observed buys only.
// Sale rows and their matched buy rows describe the same gain, never sum both.
export function tradeResults(rows: Fill[]) {
  const results = new Map<string, TradeResult>()
  const lots: { result: TradeResult; size: number; cost: number }[] = []
  let head = 0
  for (const f of rows.slice().reverse()) {
    if (f.side === 'BUY') {
      const result = { action: head < lots.length ? '加仓' : '买入' }
      lots.push({ result, size: f.size, cost: f.amount })
      results.set(lineKey(f), result)
      continue
    }
    let size = f.size,
      proceeds = f.amount,
      basis = 0
    while (size && head < lots.length) {
      const lot = lots[head]
      const matched = Math.min(size, lot.size)
      const cost = mulFloor(lot.cost, matched, lot.size)
      const value = mulFloor(proceeds, matched, size)
      const realized = (lot.result.realized ??= { pnl: 0, cost: 0 })
      realized.pnl += value - cost
      realized.cost += cost
      basis += cost
      proceeds -= value
      size -= matched
      lot.cost -= cost
      lot.size -= matched
      if (!lot.size) head++
    }
    results.set(lineKey(f), {
      action: '卖出',
      ...(size ? { missing: true } : { realized: { pnl: f.amount - basis, cost: basis } }),
    })
  }
  for (const { result, size, cost } of lots.slice(head)) {
    const { payout, mark } = rows[0]
    if (payout === null) {
      result.open = { pnl: mark === null ? null : mulFloor(size, mark, unit) - cost, cost }
    } else {
      const realized = (result.realized ??= { pnl: 0, cost: 0 })
      realized.pnl += mulFloor(size, payout, unit) - cost
      realized.cost += cost
    }
  }
  return results
}

// Only add verified fills for the exact live outcome. A position is not a fill.
// Loaded history wins on duplicates, and resolved holdings never enter pending.
export function pendingActivity(history: Fill[], snapshot: Pending) {
  const held = new Map(snapshot.positions.filter((p) => p.token).map((p) => [p.token, p]))
  const fills = [...history]
  // The two feeds may overlap. Preserve the maximum observed multiplicity,
  // without adding both copies or collapsing an entire group to one.
  const counts = new Map<string, number>()
  for (const f of history) counts.set(f.id, 1 + (counts.get(f.id) ?? 0))
  for (const f of snapshot.rows) {
    const p = held.get(f.token)
    if (!p || !isOpen(p) || p.condition !== f.condition) continue
    const left = counts.get(f.id) ?? 0
    if (left) counts.set(f.id, left - 1)
    else fills.push(f)
  }
  const rows: Fill[] = []
  const matched = new Set<string>()
  for (const f of observations(fills)) {
    const p = held.get(f.token)
    if (!p) rows.push(f)
    else if (isOpen(p) && f.payout === null) {
      rows.push({ ...f, live: true, mark: p.mark ?? f.mark })
      if (f.side === 'BUY') matched.add(f.token)
    }
  }
  return {
    rows: rows.sort((a, b) => b.at - a.at),
    unmatched: snapshot.positions.filter((p) => isOpen(p) && (!p.token || !matched.has(p.token))),
  }
}

export type TradeSort = 'time' | 'pnl' | 'roi'
export type Settlement = 'all' | 'settled' | 'pending'
export type TradeLine = {
  fill: Fill
  action: string
  pnl: number | null
  roi: number | null
  missing?: boolean
}

export function tradeLines(rows: Fill[]): TradeLine[] {
  const results = tradeResults(rows)
  return rows
    .filter((f) => !f.opening)
    .map((fill) => {
      const { action, missing, realized, open } = results.get(lineKey(fill))!
      if (fill.unverified || fill.ambiguous)
        return {
          fill,
          action: fill.side === 'BUY' ? '买入' : '卖出',
          missing: true,
          pnl: null,
          roi: null,
        }
      const pnl = missing || open?.pnl === null ? null : (realized?.pnl ?? 0) + (open?.pnl ?? 0)
      const cost = (realized?.cost ?? 0) + (open?.cost ?? 0)
      return { fill, action, missing, pnl, roi: cost && pnl !== null ? pnl / cost : null }
    })
}

export function sortedLines(groups: Fill[][], sort: TradeSort, ascending: boolean) {
  const direction = ascending ? 1 : -1
  return groups.flatMap(tradeLines).sort((a, b) => {
    if (sort === 'time') return direction * (a.fill.at - b.fill.at)
    const x = a[sort],
      y = b[sort]
    if (x === null || y === null) return Number(x === null) - Number(y === null)
    return direction * (x - y) || b.fill.at - a.fill.at
  })
}
