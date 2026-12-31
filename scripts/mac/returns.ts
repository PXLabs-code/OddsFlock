import { assertLedger, quoteLifetime, type Account, type Lot } from '@/features/copy-trading/engine'
import { ensure, mulFloor, safe } from '@/lib/accounting'
import { key, unit } from '@/types/model'

export type Member = { slot: number; account: Account; gains: Record<string, number> }

type Exposure = {
  cost: number
  realized: number
  positions: number
  partial: number
  stale: number
  missing: number
  liquid: number | null
}

// Accumulate signed gains exactly even when large credits precede offsetting debits.
function sum<T>(rows: T[], value: (row: T) => number) {
  return safe(rows.reduce((total, row) => total + BigInt(value(row)), 0n))
}

function contribution(row: Exposure) {
  const unrealized = row.liquid === null ? null : safe(row.liquid - row.cost)
  const profit = unrealized === null ? null : safe(row.realized + unrealized)
  return { ...row, unrealized, profit }
}

function exposure(lots: Lot[], realized: number, at: number) {
  let partial = 0,
    stale = 0,
    missing = 0,
    proceeds = 0n
  for (const { liquid, marked, shares, bid } of lots) {
    // The engine already allocates the visible bids once across plans sharing
    // an asset. Multiplying each lot by the best bid would reuse liquidity.
    if (!liquid || !Number.isSafeInteger(marked) || marked <= 0 || marked > at) {
      missing++
      continue
    }
    ensure(
      Number.isSafeInteger(liquid.shares) &&
        liquid.shares >= 0 &&
        liquid.shares <= shares &&
        Number.isSafeInteger(liquid.amount) &&
        liquid.amount >= 0 &&
        liquid.amount <= liquid.shares &&
        (liquid.shares === 0) === (liquid.amount === 0),
    )
    if (at - marked > quoteLifetime) stale++
    else if (liquid.shares < shares) partial++
    else if (bid === null || !Number.isSafeInteger(bid) || bid <= 0 || bid > unit) missing++
    else {
      // The allocated ladder can yield less than the best bid, never more.
      ensure(liquid.amount <= mulFloor(shares, bid, unit))
      proceeds += BigInt(liquid.amount)
    }
  }
  return contribution({
    realized,
    cost: sum(lots, (lot) => lot.cost),
    positions: lots.length,
    partial,
    stale,
    missing,
    liquid: partial || stale || missing ? null : safe(proceeds),
  })
}

function portfolio(rows: Exposure[], count: number, capital: number, cash: number) {
  const result = contribution({
    cost: sum(rows, (r) => r.cost),
    realized: sum(rows, (r) => r.realized),
    positions: sum(rows, (r) => r.positions),
    partial: sum(rows, (r) => r.partial),
    stale: sum(rows, (r) => r.stale),
    missing: sum(rows, (r) => r.missing),
    liquid: rows.some((r) => r.liquid === null) ? null : sum(rows, (r) => r.liquid!),
  })
  const equity = result.liquid === null ? null : safe(cash + result.liquid)
  if (equity !== null) ensure(equity - capital === result.profit)
  const roi = result.profit === null || capital === 0 ? null : result.profit / capital
  return { count, capital, cash, ...result, equity, roi }
}

function combined(rows: ReturnType<typeof portfolio>[]) {
  return portfolio(
    rows,
    rows.length,
    sum(rows, (r) => r.capital),
    sum(rows, (r) => r.cash),
  )
}

function individual({ slot, account, gains }: Member, at: number) {
  assertLedger(account)
  const primary = account.plans.find((p) => p.activityVersion === 'public-activity-v1')
  const orders = account.plans.find((p) => p.signalVersion === 'orders-v1')
  ensure(account.plans.length === 2 && primary && orders)
  ensure(gains && typeof gains === 'object' && !Array.isArray(gains))
  for (const [target, gain] of Object.entries(gains))
    ensure(
      (target === key(primary.target) || target === key(orders.target)) && Number.isSafeInteger(gain),
    )

  const plans = [primary, orders].map((plan) => {
    const feed = plan.activityVersion ?? plan.signalVersion
    const wallet = plan.target.address
    ensure(feed && /^0x[0-9a-f]{40}$/.test(wallet) && !/^0x0{40}$/.test(wallet))
    const target = key(plan.target)
    const lots = account.lots.filter((lot) => lot.target === target)
    const realized = Object.hasOwn(gains, target) ? gains[target] : 0
    return { slot, wallet, feed, ...exposure(lots, realized, at) }
  })
  const summary = portfolio(plans, 1, account.capital, account.cash)
  ensure(summary.realized === account.realized)
  return { plans, account: { slot, wallet: primary.target.address, ...summary } }
}

// All money is in integer microdollars. ROI is a ratio, e.g. 0.01 means 1%.
// Both channels share one account balance. Only the public wallet determines
// group membership, while each plan contributes its own gains and open lots.
export function returns(members: Member[], at: number) {
  ensure(Number.isSafeInteger(at) && at > 0 && members.length > 0 && members.length <= 100)
  const slots = new Set<number>()
  for (const { slot } of members) {
    ensure(Number.isSafeInteger(slot) && slot >= 1 && slot <= 100 && !slots.has(slot))
    slots.add(slot)
  }
  const rows = [...members].sort((a, b) => a.slot - b.slot).map((m) => individual(m, at))
  const accounts = rows.map((r) => r.account)
  const plans = rows.flatMap((r) => r.plans)
  const byWallet = new Map<string, typeof accounts>()
  for (const account of accounts) {
    const group = byWallet.get(account.wallet) ?? []
    group.push(account)
    byWallet.set(account.wallet, group)
  }
  const groups = [...byWallet.keys()].sort().map((wallet) => ({
    wallet,
    ...combined(byWallet.get(wallet)!),
  }))
  return { at, total: combined(accounts), groups, accounts, plans }
}
