// Strategy fixtures for exercising independent clients, never financial advice.
// Decisions use only the currently visible ladder, odds and the agent's own inventory.
import assert from 'node:assert/strict'
import type { V3Order, V3Side } from '../../src/v3/types'

export const agents = ['ladder', 'parity', 'impulse'] as const
export type Agent = (typeof agents)[number]
export const marketCount = 20
export const passes = 17
export const unit = 1_000_000n
export const seed = 10_000n * unit
export const gasBudget = 500_000_000_000_000_000n
export const policies = {
  ladder: {
    transport: 'SDK',
    perOrder: 22n * unit,
    gross: 2400n * unit,
    exposure: 1600n * unit,
    maxShares: 24,
  },
  parity: {
    transport: 'REST',
    perOrder: 15n * unit,
    gross: 2100n * unit,
    exposure: 1400n * unit,
    maxShares: 20,
  },
  impulse: {
    transport: 'MCP',
    perOrder: 20n * unit,
    gross: 3100n * unit,
    exposure: 2250n * unit,
    maxShares: 30,
  },
} as const

export type Signal = { marketId: number; asset: string; targetE8: string; yesBps: number }
export type Inventory = { yes: number; no: number }
const opposite = (side: V3Side): V3Side => (side === 'YES' ? 'NO' : 'YES')
export function decide(
  name: Agent,
  pass: number,
  market: Signal,
  ladder: Signal[],
  held: Inventory,
  prior?: number,
): V3Order {
  assert(Number.isInteger(pass) && pass >= 0 && pass < passes)
  assert(market.yesBps >= 1 && market.yesBps <= 9999)
  const { marketId, yesBps } = market
  const balance = (s: V3Side) => (s === 'YES' ? held.yes : held.no)
  const trade = (side: V3Side, delta: number): V3Order => {
    assert(Number.isInteger(delta) && delta !== 0 && Math.abs(delta) <= policies[name].maxShares)
    // Leave a non-empty position in every market for actual end-of-round settlement.
    assert(delta > 0 || balance(side) > -delta)
    return { marketId, action: delta > 0 ? 'buy' : 'sell', side, shares: Math.abs(delta) }
  }

  if (name === 'ladder') {
    // Target inventory rises in two-pass waves with risk reductions at odd
    // checkpoints. Rank against the median strike, without reading future prices.
    const strikes = ladder
      .filter((s) => s.asset === market.asset)
      .map((s) => BigInt(s.targetE8))
      .sort((a, b) => (a > b ? 1 : a < b ? -1 : 0))
    assert.equal(strikes.length, 5)
    const rank = strikes.indexOf(BigInt(market.targetE8))
    assert(rank >= 0)
    const side: V3Side = rank <= 2 ? 'YES' : 'NO'
    const target = (5 + Math.abs(2 - rank)) * 2 + 2 * pass - 6 * (pass % 2)
    return trade(side, target - balance(side))
  }
  if (name === 'parity') {
    // Buy below even odds. Every third pass reduce the larger inventory,
    // keeping both exposure and the size of any individual trade bounded.
    const heavy = held.yes >= held.no ? 'YES' : 'NO'
    if (pass % 3 === 2 && balance(heavy) > 1)
      return trade(heavy, -Math.min(20, Math.max(1, Math.floor(balance(heavy) / 3))))
    const cheap = yesBps === 5000 ? opposite(heavy) : yesBps < 5000 ? 'YES' : 'NO'
    return trade(cheap, 6 + Math.min(8, Math.floor(Math.abs(yesBps - 5000) / 8)))
  }

  // A change of direction triggers a partial exit. Otherwise follow the most
  // recent price movement and trim every fourth pass regardless of direction.
  const change = yesBps - (prior ?? 5000)
  const trend: V3Side = change === 0 ? (yesBps >= 5000 ? 'YES' : 'NO') : change > 0 ? 'YES' : 'NO'
  const stale = opposite(trend)
  const crowded = held.yes > held.no ? 'YES' : 'NO'
  if (pass % 4 === 3 && balance(crowded) > 1)
    return trade(crowded, -Math.min(30, Math.floor(balance(crowded) / 2)))
  if (Math.abs(change) > 4 && balance(stale) > 3)
    return trade(stale, -Math.min(30, Math.ceil(balance(stale) / 3)))
  return trade(trend, 9 + Math.min(11, Math.abs(change)))
}

export type Budget = { gross: bigint; exposure: bigint; gas: bigint }
export function initialBudget(): Budget {
  return { gross: 0n, exposure: 0n, gas: 0n }
}
export function withinBudget(
  name: Agent,
  before: Budget,
  networkFee: bigint,
  order?: V3Order,
  amount = 0n,
): Budget {
  const policy = policies[name]
  const next = { ...before, gas: before.gas + networkFee }
  assert(networkFee >= 0n && next.gas <= gasBudget, 'Fee budget exceeded')
  if (!order) return next
  assert(Number.isSafeInteger(order.shares) && order.shares > 0 && order.shares <= policy.maxShares)
  assert(amount > 0n && amount <= unit * BigInt(order.shares))
  if (order.action === 'buy') {
    assert(amount <= policy.perOrder, 'Purchase too large')
    next.gross += amount
    next.exposure += amount
  } else {
    next.exposure -= amount
  }
  assert(next.gross <= policy.gross && next.exposure <= policy.exposure, 'Agent budget exceeded')
  return next
}
