import { key, unit, type Rules, type Fill, type Target } from '@/types/model'
import { mulFloor, safe } from '@/lib/accounting'
import { toMicro } from '@/lib/metrics'
import { valid } from '@/features/copy-trading/simulation'

export type Strategy = {
  target: Target
  rules: Rules
  since: number
  checked: number
  seen: string[]
  paused: boolean
  bursts: Record<string, { at: number; spent: number }>
  warning?: string
}
export type Lot = {
  target: string
  asset: string
  market: string
  title: string
  outcome: string
  shares: number
  cost: number
  bid: number | null
  marked: number
}
export type RecordLine = {
  at: number
  target: string
  title: string
  outcome: string
  action: string
  price: number | null
  amount: number
  gain: number
}
export type Account = {
  capital: number
  cash: number
  limit: number
  realized: number
  plans: Strategy[]
  lots: Lot[]
}
export type Summary = { account: Account; revision: number; history: RecordLine[]; stars: Target[] }
export const blankAccount = (): Account => ({
  capital: 0,
  cash: 0,
  limit: 0,
  realized: 0,
  plans: [],
  lots: [],
})
export type Level = { price: number; size: number }
export type Quote = { asks: Level[]; bids: Level[]; payout: number | null }
export type Signal = { plan: Strategy; fill: Fill; before?: number }
export const riskValid = (r: Rules) =>
  valid(r) &&
  [r.stop, r.take, r.limit].every((n) => typeof n === 'number' && Number.isFinite(n)) &&
  r.stop! >= 0 &&
  r.stop! <= 100 &&
  r.take! >= 0 &&
  r.take! <= 100000 &&
  r.limit! >= 0.01 &&
  r.limit! <= 1000000

// Start from the source's actual remaining shares, including pre-follow inventory.
// Undo later executions to recover the denominator for each sale.
export function signals(plan: Strategy, latestFirst: Fill[], remaining: Map<string, number> | null) {
  const after = remaining && new Map(remaining)
  const out: Signal[] = []
  const invalid = new Set<string>()
  for (const fill of latestFirst) {
    const id = fill.asset
    let before: number | undefined
    if (id && after && !invalid.has(id)) {
      const size = after.get(id) ?? 0
      if (fill.side === 'SELL') {
        before = safe(size + fill.size)
        after.set(id, before)
      } else if (size + 1 < fill.size) invalid.add(id)
      else after.set(id, Math.max(0, size - fill.size))
    }
    out.push({ plan, fill, before })
  }
  return out.reverse()
}

// Consume visible depth in price order. Do not reuse liquidity for other
// sources in this account's same scan. All amounts and shares use 1e-6.
function execute(levels: Level[], buy: boolean, requested: number) {
  let amount = 0,
    shares = 0
  for (const l of levels) {
    const size = buy
      ? Math.min(l.size, mulFloor(requested - amount, unit, l.price))
      : Math.min(l.size, requested - shares)
    if (!size) continue
    const value = mulFloor(size, l.price, unit)
    if (!value) continue
    amount = safe(amount + value)
    shares = safe(shares + size)
    l.size -= size
    if ((buy ? amount : shares) >= requested) break
  }
  return { amount, shares, price: shares ? mulFloor(amount, unit, shares) : null }
}

export function applyScan(
  a: Account,
  events: Signal[],
  quotes: Map<string, Quote>,
  at: number,
  manual?: Lot,
) {
  const log: RecordLine[] = []
  const blocked = new Set<string>()
  function note(
    h: Pick<Lot, 'target' | 'title' | 'outcome'>,
    action: string,
    price: number | null = null,
    amount = 0,
    gain = 0,
  ) {
    log.push({ target: h.target, title: h.title, outcome: h.outcome, action, at, price, amount, gain })
  }
  function sell(h: Lot, amountToSell: number, action: string, q: Quote | undefined) {
    const { amount, shares, price } =
      q?.payout != null
        ? { amount: mulFloor(h.shares, q.payout, unit), shares: h.shares, price: q.payout }
        : execute(q?.bids ?? [], false, amountToSell)
    if (!shares) {
      note(h, '未成交 · 无买盘')
      return
    }
    const basis = mulFloor(h.cost, shares, h.shares)
    h.shares -= shares
    h.cost -= basis
    a.cash = safe(a.cash + amount)
    a.realized = safe(a.realized + amount - basis)
    note(h, action + (shares < amountToSell ? ' · 部分成交' : ''), price, amount, amount - basis)
  }
  for (const lot of a.lots) {
    if (manual && lot !== manual) continue
    const q = quotes.get(lot.asset)
    const plan = a.plans.find((p) => key(p.target) === lot.target)!
    lot.bid = q?.bids[0]?.price ?? null
    lot.marked = at
    const roi =
      lot.bid === null ? null : (100 * (mulFloor(lot.shares, lot.bid, unit) - lot.cost)) / lot.cost
    const reason =
      q?.payout != null
        ? '结算'
        : manual
          ? '手动平仓'
          : roi !== null && plan.rules.stop && roi <= -plan.rules.stop
            ? '止损'
            : roi !== null && plan.rules.take && roi >= plan.rules.take
              ? '止盈'
              : ''
    if (reason) {
      sell(lot, lot.shares, reason, q)
      blocked.add(lot.target + ':' + lot.asset)
    }
  }
  for (const { plan, fill, before } of events.sort((x, y) => x.fill.at - y.fill.at)) {
    const target = key(plan.target)
    if (plan.paused || fill.at <= plan.since) continue
    const { asset, condition: market, title, outcome } = fill
    const label = { target, title, outcome }
    if (!asset || !market) {
      note(label, '跳过 · 市场标识不完整')
      continue
    }
    const q = quotes.get(asset)
    if (q?.payout != null || blocked.has(target + ':' + asset)) continue
    let h = a.lots.find((l) => l.target === target && l.asset === asset)
    const r = plan.rules
    if (fill.side === 'SELL') {
      delete plan.bursts[asset]
      if (!r.sync || !h?.shares) continue
      if (!before || before < fill.size) {
        note(h, '跳过 · 原持仓无法核实')
        continue
      }
      const size = mulFloor(h.shares, fill.size, before)
      if (size) sell(h, size, '跟随卖出', q)
      continue
    }
    const prior = plan.bursts[asset]
    const burst = prior && Math.abs(fill.at - prior.at) <= 90 ? prior : { at: fill.at, spent: 0 }
    burst.at = Math.max(burst.at, fill.at)
    plan.bursts[asset] = burst
    if (r.mode === 'fixed' && burst.spent) continue
    const cost = a.lots.filter((l) => l.market === market).reduce((n, l) => n + l.cost, 0)
    const desired =
      r.mode === 'fixed'
        ? toMicro(r.value)
        : Math.min(toMicro(r.cap) - burst.spent, mulFloor(fill.amount, toMicro(r.value), 100 * unit))
    if (desired <= 0) continue
    const budget = Math.min(desired, a.limit - cost)
    if (budget <= 0) {
      note(label, '跳过 · 市场投入上限')
      continue
    }
    if (budget > a.cash) {
      note(label, '跳过 · 余额不足')
      continue
    }
    const { amount, shares, price } = execute(q?.asks ?? [], true, budget)
    if (!shares) {
      note(label, '跳过 · 无可成交卖盘')
      continue
    }
    if (!h) {
      h = { ...label, asset, market, shares: 0, cost: 0, bid: q?.bids[0]?.price ?? null, marked: at }
      a.lots.push(h)
    }
    a.cash -= amount
    h.shares = safe(h.shares + shares)
    h.cost += amount
    burst.spent += amount
    note(h, '跟随买入', price, amount)
  }
  a.lots = a.lots.filter((l) => l.shares > 0)
  if (a.cash < 0 || a.cash + a.lots.reduce((n, h) => n + h.cost, 0) !== a.capital + a.realized)
    throw Error('UNBALANCED')
  return log
}
