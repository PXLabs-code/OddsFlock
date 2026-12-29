import { key, unit, type Rules, type Fill, type Target } from '@/types/model'
import { mulFloor, safe } from '@/lib/accounting'
import { toMicro } from '@/lib/metrics'
import { valid } from '@/features/copy-trading/simulation'

type BuyGroup = { first: number; at: number; spent: number; until?: number }
type SplitHistory = { at: number; groups: BuyGroup[]; sales: number[]; closedThrough?: number }
type LegacyBurst = { at: number; spent: number }

function groupsFor(plan: Strategy, asset: string, at: number): SplitHistory {
  const prior = plan.bursts[asset]
  if (prior && 'groups' in prior) {
    prior.at = Math.max(prior.at, at)
    return prior
  }
  const state: SplitHistory = {
    at: Math.max(prior?.at ?? 0, at),
    groups: prior ? [{ first: prior.at, ...prior }] : [],
    sales: [],
  }
  plan.bursts[asset] = state
  return state
}

// A late print may belong to the preceding group even if a newer group has
// already traded. Preserve both until neither can fall in the overlap.
function buyGroup(plan: Strategy, asset: string, at: number) {
  const state = groupsFor(plan, asset, at)
  const previousSale = state.sales.find((t) => t <= at) ?? 0
  const nextSale = state.sales.filter((t) => t > at).at(-1)
  const current: BuyGroup = { first: at, at, spent: 0, until: nextSale }
  state.groups = state.groups.filter((g) => {
    if (
      g.at < previousSale ||
      (g.until && g.until <= at) ||
      (nextSale && g.first >= nextSale) ||
      g.at + 90 < at ||
      g.first > at + 90
    )
      return true
    current.at = Math.max(current.at, g.at)
    current.first = Math.min(current.first, g.first)
    current.spent = safe(current.spent + g.spent)
    return false
  })
  state.groups.push(current)
  return current
}

function separateBuys(plan: Strategy, asset: string, at: number) {
  const state = groupsFor(plan, asset, at)
  if (!state.sales.includes(at)) state.sales.push(at)
  state.sales.sort((a, b) => b - a)
  for (const g of state.groups) if (g.at <= at && (!g.until || g.until > at)) g.until = at
  return state
}

export function retireGroups(plan: Strategy, oldest: number) {
  for (const [asset, state] of Object.entries(plan.bursts)) {
    if (state.at < oldest) delete plan.bursts[asset]
    else if ('groups' in state) {
      state.groups = state.groups.filter((g) => g.at >= oldest)
      state.sales = state.sales.filter((at) => at >= oldest)
    }
  }
}

export type Strategy = {
  signalVersion?: 'orders-v1'
  activityVersion?: 'public-activity-v1'
  target: Target
  rules: Rules
  since: number
  checked: number
  seen: string[]
  backlog?: string
  // Earlier rules still apply to late fills in the replay window.
  revisions?: { until: number; rules: Rules; version: number }[]
  version?: number
  paused: boolean
  bursts: Record<string, LegacyBurst | SplitHistory>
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
  liquid?: { shares: number; amount: number }
  // Only additions still in the late-signal window need separate share counts.
  recentBuys?: Record<string, number>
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
  asset?: string
  market?: string
  shares?: number
  basis?: number
  sourceId?: string
  sourceAt?: number
  sourceAmount?: number
  reportedAmount?: number
  sourceShares?: number
  sourceBefore?: number
  eligibleShares?: number
  rule?: Rules
  quoteAt?: number
  rulesVersion?: number
  cashAfter?: number
  remaining?: number
}
export type Account = {
  capital: number
  cash: number
  limit: number
  limits?: { until: number; limit: number }[]
  realized: number
  plans: Strategy[]
  lots: Lot[]
}
export type Summary = { account: Account; revision: number; history: RecordLine[]; stars: Target[] }
export const quoteLifetime = 120
export const blankAccount = (): Account => ({
  capital: 0,
  cash: 0,
  limit: 0,
  realized: 0,
  plans: [],
  lots: [],
})

// Validate both sides without adding near-boundary integers in floating point.
// An inconsistent imported or interrupted snapshot must not fund another fill.
export function assertLedger(a: Account) {
  const bad = () => {
    throw Error('UNBALANCED')
  }
  if (
    ![a.capital, a.cash, a.realized, a.limit].every(Number.isSafeInteger) ||
    a.capital < 0 ||
    a.cash < 0 ||
    a.limit < 0 ||
    !Array.isArray(a.plans) ||
    !Array.isArray(a.lots)
  )
    bad()
  const plans = new Set(a.plans.map((p) => key(p.target)))
  if (
    a.plans.some(
      (p) =>
        (p.signalVersion !== undefined &&
          (p.signalVersion !== 'orders-v1' || p.target.source !== 'wallet')) ||
        (p.activityVersion !== undefined &&
          (p.activityVersion !== 'public-activity-v1' ||
            p.target.source !== 'wallet' ||
            p.signalVersion !== undefined)),
    )
  )
    bad()
  if (plans.size !== a.plans.length) bad()
  const lots = new Set<string>()
  const markets = new Map<string, string>()
  let balance = BigInt(a.cash)
  for (const h of a.lots) {
    const id = h.target + ':' + h.asset
    if (
      !plans.has(h.target) ||
      !h.asset ||
      !h.market ||
      lots.has(id) ||
      (markets.has(h.asset) && markets.get(h.asset) !== h.market) ||
      !Number.isSafeInteger(h.shares) ||
      h.shares <= 0 ||
      !Number.isSafeInteger(h.cost) ||
      h.cost < 0
    )
      bad()
    markets.set(h.asset, h.market)
    lots.add(id)
    if (h.recentBuys !== undefined) {
      if (!h.recentBuys || typeof h.recentBuys !== 'object' || Array.isArray(h.recentBuys)) bad()
      let available = h.shares
      for (const [time, shares] of Object.entries(h.recentBuys)) {
        if (
          !/^[1-9]\d{0,11}$/.test(time) ||
          !Number.isSafeInteger(shares) ||
          shares <= 0 ||
          shares > available
        )
          bad()
        available -= shares
      }
    }
    balance += BigInt(h.cost)
  }
  if (balance !== BigInt(a.capital) + BigInt(a.realized)) bad()
}
export type Level = { price: number; size: number }
export type Quote = { asks: Level[]; bids: Level[]; payout: number | null; observedAt?: number }
export type Signal = { plan: Strategy; fill: Fill; before?: number }
// These paths intentionally create no RecordLine. Report the branch actually
// taken, without changing the ledger or inferring it later from a missing row.
export const silentDecisions = [
  'PLAN_PAUSED',
  'BEFORE_PLAN',
  'SETTLED',
  'ASSET_ALREADY_HANDLED',
  'SYNC_DISABLED',
  'SALE_WITHOUT_HOLDING',
  'FIXED_GROUP',
  'ZERO_DESIRED',
] as const
export type SilentDecision = (typeof silentDecisions)[number]
export function ruleAt(plan: Strategy, time: number) {
  return plan.revisions?.find((entry) => time <= entry.until) ?? plan
}
export function adjustRules(a: Account, plan: Strategy, rules: Rules, at: number, revision: number) {
  if (!plan.paused && plan.since < at && plan.revisions?.at(-1)?.until !== at) {
    ;(plan.revisions ??= []).push({ until: at, rules: plan.rules, version: plan.version ?? 0 })
  }
  const limit = toMicro(rules.limit!)
  if (a.limit !== limit && a.limits?.at(-1)?.until !== at) {
    ;(a.limits ??= []).push({ until: at, limit: a.limit })
  }
  plan.version = revision
  plan.rules = rules
  a.limit = limit
}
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
    // The dedicated public-activity feed requires an observed balance. An
    // omitted token on the open-positions endpoint is not an explicit zero.
    if (id && after && !invalid.has(id) && (!plan.activityVersion || after.has(id))) {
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

// A signal can arrive after we have already copied newer buys. Those shares
// were never available to this sale. Full and partial exits reduce the
// eligible vintages proportionally, without changing the average-cost basis.
function heldAt(lot: Lot, time: number) {
  let shares = lot.shares
  for (const [at, size] of Object.entries(lot.recentBuys ?? {})) if (Number(at) > time) shares -= size
  return shares
}
function consumeShares(lot: Lot, sold: number, eligible: number, time: number) {
  if (!lot.recentBuys) return
  let total = 0,
    allocated = 0
  // Cumulative rounding keeps fractional shares from being removed twice.
  for (const at of Object.keys(lot.recentBuys).sort((a, b) => Number(b) - Number(a))) {
    if (Number(at) > time) continue
    total += lot.recentBuys[at]
    const through = mulFloor(total, sold, eligible)
    lot.recentBuys[at] -= through - allocated
    if (!lot.recentBuys[at]) delete lot.recentBuys[at]
    allocated = through
  }
}

export function applyScan(
  a: Account,
  events: Signal[],
  quotes: Map<string, Quote>,
  at: number,
  manual?: Lot,
  decision?: (plan: Strategy, fill: Fill, reason: SilentDecision) => void,
) {
  const log: RecordLine[] = []
  let signal: Fill | undefined
  let sourceBefore: number | undefined
  let eligibleShares: number | undefined
  let rule: Rules | undefined
  let version: number | undefined
  const blocked = new Set<string>()
  function note(
    h: Pick<Lot, 'target' | 'title' | 'outcome'> & Partial<Lot>,
    action: string,
    price: number | null = null,
    amount = 0,
    gain = 0,
    shares = 0,
    basis = 0,
  ) {
    const asset = h.asset ?? signal?.asset
    log.push({
      target: h.target,
      title: h.title,
      outcome: h.outcome,
      action,
      at,
      price,
      amount,
      gain,
      asset,
      market: h.market ?? signal?.condition,
      shares,
      basis,
      sourceId: signal?.id,
      sourceAt: signal?.at,
      rulesVersion: version,
      sourceAmount: signal?.amount,
      reportedAmount: signal?.reportedAmount,
      sourceShares: signal?.size,
      sourceBefore,
      eligibleShares,
      rule,
      quoteAt: asset ? quotes.get(asset)?.observedAt : undefined,
      cashAfter: a.cash,
      remaining: h.shares,
    })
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
    consumeShares(h, shares, eligibleShares ?? h.shares, signal?.at ?? Infinity)
    h.shares -= shares
    h.cost -= basis
    a.cash = safe(a.cash + amount)
    a.realized = safe(a.realized + amount - basis)
    note(
      h,
      action + (shares < amountToSell ? ' · 部分成交' : ''),
      price,
      amount,
      amount - basis,
      shares,
      basis,
    )
  }
  for (const lot of a.lots) {
    if (manual && lot !== manual) continue
    const q = quotes.get(lot.asset)
    const plan = a.plans.find((p) => key(p.target) === lot.target)!
    version = plan.version ?? 0
    rule = { ...plan.rules, limit: a.limit / unit }
    // Another lot in this account may already have consumed the best bid.
    lot.bid = q?.bids.find((level) => level.size > 0)?.price ?? null
    lot.marked = q ? (q.observedAt ?? at) : 0
    const gain =
      lot.bid === null || lot.cost === 0
        ? null
        : 100n * BigInt(unit) * (BigInt(mulFloor(lot.shares, lot.bid, unit)) - BigInt(lot.cost))
    const reason =
      q?.payout != null
        ? '结算'
        : manual
          ? '手动平仓'
          : gain !== null &&
              plan.rules.stop &&
              gain <= -BigInt(toMicro(plan.rules.stop)) * BigInt(lot.cost)
            ? '止损'
            : gain !== null &&
                plan.rules.take &&
                gain >= BigInt(toMicro(plan.rules.take)) * BigInt(lot.cost)
              ? '止盈'
              : ''
    if (reason) {
      const before = lot.shares
      sell(lot, lot.shares, reason, q)
      if (lot.shares < before) separateBuys(plan, lot.asset, at).closedThrough = at
      blocked.add(lot.target + ':' + lot.asset)
    }
  }
  for (const { plan, fill, before } of events.sort(
    (x, y) => x.fill.at - y.fill.at || (x.fill.sequence ?? 0) - (y.fill.sequence ?? 0),
  )) {
    const target = key(plan.target)
    if (plan.paused || fill.at <= plan.since) {
      decision?.(plan, fill, plan.paused ? 'PLAN_PAUSED' : 'BEFORE_PLAN')
      continue
    }
    signal = fill
    eligibleShares = undefined
    const config = ruleAt(plan, fill.at)
    version = config.version ?? 0
    const priorLimit = a.limits?.find((x) => fill.at <= x.until)?.limit ?? a.limit
    const marketLimit = Math.min(a.limit, priorLimit)
    rule = { ...config.rules, limit: marketLimit / unit }
    sourceBefore = before
    const { asset, condition: market, title, outcome } = fill
    const label = { target, title, outcome }
    if (!asset || !market) {
      note(label, '跳过 · 市场标识不完整')
      continue
    }
    const q = quotes.get(asset)
    if (q?.payout != null || fill.payout != null) {
      decision?.(plan, fill, 'SETTLED')
      continue
    }
    if (blocked.has(target + ':' + asset)) {
      decision?.(plan, fill, 'ASSET_ALREADY_HANDLED')
      continue
    }
    if (a.lots.some((l) => l.asset === asset && l.market !== market)) {
      note(label, '跳过 · 市场标识不一致')
      continue
    }
    let h = a.lots.find((l) => l.target === target && l.asset === asset)
    const r = config.rules
    const state = plan.bursts[asset]
    if (state && 'closedThrough' in state && fill.at <= (state.closedThrough ?? 0)) {
      note(label, '跳过 · 已执行平仓或风控')
      continue
    }
    if (fill.side === 'SELL') {
      separateBuys(plan, asset, fill.at)
      if (!r.sync || !h?.shares) {
        decision?.(plan, fill, !r.sync ? 'SYNC_DISABLED' : 'SALE_WITHOUT_HOLDING')
        continue
      }
      if (!before || before < fill.size) {
        note(h, '跳过 · 原持仓无法核实')
        continue
      }
      eligibleShares = heldAt(h, fill.at)
      const size = mulFloor(eligibleShares, fill.size, before)
      if (size) sell(h, size, '跟随卖出', q)
      else note(h, eligibleShares ? '跳过 · 低于模拟精度' : '跳过 · 卖出时尚无跟单持仓')
      continue
    }
    const burst = buyGroup(plan, asset, fill.at)
    if (r.mode === 'fixed' && burst.spent) {
      decision?.(plan, fill, 'FIXED_GROUP')
      continue
    }
    const cost = a.lots.filter((l) => l.market === market).reduce((n, l) => safe(n + l.cost), 0)
    const desired =
      r.mode === 'fixed'
        ? toMicro(r.value)
        : Math.min(toMicro(r.cap) - burst.spent, mulFloor(fill.amount, toMicro(r.value), 100 * unit))
    if (desired <= 0) {
      decision?.(plan, fill, 'ZERO_DESIRED')
      continue
    }
    if (state && 'sales' in state && state.sales.some((t) => t > fill.at && ruleAt(plan, t).rules.sync)) {
      note(label, '跳过 · 已观察到后续同步卖出')
      continue
    }
    const budget = Math.min(desired, marketLimit - cost)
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
      h = {
        ...label,
        asset,
        market,
        shares: 0,
        cost: 0,
        bid: q?.bids[0]?.price ?? null,
        marked: q?.observedAt ?? at,
      }
      a.lots.push(h)
    }
    a.cash -= amount
    h.shares = safe(h.shares + shares)
    const additions = (h.recentBuys ??= {})
    additions[fill.at] = safe((additions[fill.at] ?? 0) + shares)
    h.cost = safe(h.cost + amount)
    burst.spent = safe(burst.spent + amount)
    note(h, '跟随买入', price, amount, 0, shares, amount)
  }
  a.lots = a.lots.filter((l) => l.shares > 0)
  // A mark is not a guaranteed exit. Allocate the remaining ladder only once
  // across positions in the same asset, independently of the actual executions.
  const available = new Map<string, Level[]>()
  for (const h of a.lots) {
    const q = quotes.get(h.asset)
    if (!q && manual) continue
    if (!q) {
      delete h.liquid
      continue
    }
    const bids = available.get(h.asset) ?? q.bids.map((l) => ({ ...l }))
    available.set(h.asset, bids)
    const { shares, amount } = execute(bids, false, h.shares)
    h.liquid = { shares, amount }
    h.bid = q.bids.find((l) => l.size > 0)?.price ?? null
    h.marked = q.observedAt ?? at
  }
  assertLedger(a)
  return log
}
