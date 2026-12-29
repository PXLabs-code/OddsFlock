import { mulFloor, safe } from '@/lib/accounting'
import { toMicro } from '@/lib/metrics'
import { type Fill, type Rules, type Target, unit } from '@/types/model'

export type Book = {
  signalVersion?: 'orders-v1'
  target: Target
  rules: Rules
  revisions?: { until: number; rules: Rules }[]
  settledAt?: Record<string, number>
  started: number
  since: number
  paused: boolean
  updated: number
  fills: Fill[]
}
export type Holding = { token: string; size: number; basis: number; original: number; last: Fill }
export type Entry = {
  fill: Fill
  amount: number
  size: number
  balance: number
  realized: number
  remaining: number
  skip?: string
}
export function valid(r: Rules) {
  const amount = (n: number) => Number.isFinite(n) && n >= 0.01 && n <= 1_000_000
  return (
    !!r &&
    typeof r === 'object' &&
    !Array.isArray(r) &&
    amount(r.capital) &&
    amount(r.cap) &&
    amount(r.value) &&
    (r.mode === 'fixed' || (r.mode === 'ratio' && r.value <= 100)) &&
    typeof r.sync === 'boolean'
  )
}
export function unique(rows: Fill[]) {
  return [...new Map(rows.map((f) => [f.id, f])).values()].sort(
    (a, b) => b.at - a.at || (b.sequence ?? 0) - (a.sequence ?? 0),
  )
}
export function absorb(
  book: Book,
  page: Fill[],
  updated: number,
  marks?: Map<string, { payout: number | null; bid: { price: number } | null }>,
): Book {
  if (book.paused || updated < book.updated) return book
  const known = new Set(book.fills.map((t) => t.id))
  // A later observation can update the mark or settlement, but must not
  // retroactively change the economic terms of an executed trade.
  const fresh = page.filter(
    (t) =>
      !known.has(t.id) &&
      t.at > book.since &&
      t.at <= updated &&
      !t.ambiguous &&
      !t.unverified &&
      (!book.signalVersion || (t.at > book.updated && t.execution && t.payout === null)),
  )
  const rows = unique([...book.fills, ...fresh])
  // Re-read marks and final outcomes even when there are no new buys.
  const quotes = new Map(
    page
      .slice()
      .reverse()
      .map((t) => [t.token, t]),
  )
  // When the provider has no settlement timestamp, only reuse proceeds
  // for fills after the first observation of a final outcome.
  const settledAt = { ...book.settledAt }
  // A repeated trade can arrive without a quote. Keep the first confirmed
  // settlement across duplicates, pages and temporary indexing failures.
  const final = new Map<string, number>()
  for (const t of [...book.fills, ...page]) {
    if (t.payout != null && !final.has(t.token)) final.set(t.token, t.payout)
  }
  for (const t of rows) {
    const payout = marks?.get(t.token)?.payout
    if (payout != null && !final.has(t.token)) final.set(t.token, payout)
    if (final.has(t.token)) settledAt[t.token] ??= updated
  }
  return {
    ...book,
    settledAt,
    updated,
    fills: rows.map((t) => {
      const q = quotes.get(t.token)
      return {
        ...t,
        mark: marks?.get(t.token)?.bid?.price ?? q?.mark ?? null,
        payout: final.get(t.token) ?? null,
      }
    }),
  }
}
// Historical and forward books share rounding and conservation rules. No cash is
// released from settlement ahead of a trade when settlement time is unknown.
export function simulateBook(b: Book) {
  return simulate(b.fills, b.rules, b.revisions, b.settledAt)
}
export function simulate(
  input: Fill[],
  rules: Rules,
  revisions: Book['revisions'] = [],
  settledAt: Book['settledAt'] = {},
) {
  if (!valid(rules)) throw Error('INVALID_RULES')
  const initial = toMicro(rules.capital)
  let cash = initial,
    spent = 0,
    received = 0,
    realized = 0
  const holdings = new Map<string, Holding>()
  const available = new Map<string, number>()
  function consume(fill: Fill, n: number) {
    if (!fill.execution) return true
    const key = [fill.token, fill.side, fill.execution.at].join('/')
    const depth = Math.min(available.get(key) ?? fill.execution.depth, fill.execution.depth)
    if (n > depth) return false
    available.set(key, depth - n)
    return true
  }
  const entries: Entry[] = []
  const settlements: { holding: Holding; value: number; gain: number }[] = []
  function settle(h: Holding, payout: number) {
    const value = mulFloor(h.size, payout, unit)
    cash = safe(cash + value)
    received = safe(received + value)
    realized = safe(realized + value - h.basis)
    settlements.push({ holding: h, value, gain: value - h.basis })
  }
  const events = Object.entries(settledAt).sort((a, b) => a[1] - b[1])
  let index = 0,
    totalShares = 0
  for (const fill of unique(input).reverse()) {
    while (index < events.length && events[index][1] < fill.at) {
      const [id] = events[index++]
      const h = holdings.get(id)
      if (h && h.size && h.last.payout !== null) {
        settle(h, h.last.payout)
        holdings.delete(id)
      }
    }
    const { token, side, size } = fill
    const price = fill.execution?.price ?? fill.price
    const config = revisions.find((r) => fill.at <= r.until)?.rules ?? rules,
      cap = toMicro(config.cap)
    const h = holdings.get(token) ?? { token, size: 0, basis: 0, original: 0, last: fill }
    h.last = fill
    holdings.set(token, h)
    const entry: Entry = { fill, size: 0, amount: 0, realized: 0, balance: cash, remaining: h.size }
    const failed = (skip: string) => {
      entries.push({ ...entry, skip })
    }
    if (side === 'BUY') {
      h.original = safe(h.original + size)
      if (price <= 0) {
        failed('缺少成交价')
        continue
      }
      const amount =
        config.mode === 'fixed'
          ? toMicro(config.value)
          : mulFloor(fill.amount, toMicro(config.value), 100 * unit)
      const budget = Math.min(amount, cap)
      if (budget > cash) {
        failed('余额不足')
        continue
      }
      const rawShares = (BigInt(budget) * BigInt(unit)) / BigInt(price)
      if (rawShares > BigInt(Number.MAX_SAFE_INTEGER - totalShares - initial)) {
        failed('超出模拟精度')
        continue
      }
      const shares = Number(rawShares)
      if (shares < 1) {
        failed('低于模拟精度')
        continue
      }
      if (!consume(fill, shares)) {
        failed('盘口深度不足')
        continue
      }
      totalShares += shares
      entry.size = shares
      entry.amount = budget
      cash -= budget
      spent = safe(spent + budget)
      h.size = safe(h.size + shares)
      h.basis += budget
    } else {
      const original = h.original
      h.original = Math.max(0, original - size)
      if (!config.sync) {
        failed('未开启同步卖出')
        continue
      }
      if (!h.size || !original) {
        failed('无可卖持仓')
        continue
      }
      const before = fill.sourceBefore ?? original
      const sold = mulFloor(h.size, Math.min(size, before), before)
      if (!sold) {
        failed('低于模拟精度')
        continue
      }
      const basis = mulFloor(h.basis, sold, h.size)
      if (!consume(fill, sold)) {
        failed('盘口深度不足')
        continue
      }
      entry.amount = mulFloor(sold, price, unit)
      entry.size = sold
      entry.realized = entry.amount - basis
      cash = safe(cash + entry.amount)
      received = safe(received + entry.amount)
      h.size -= sold
      h.basis -= basis
      realized = safe(realized + entry.realized)
    }
    entries.push({ ...entry, remaining: h.size, balance: cash })
  }
  const positions: Holding[] = []
  let open: number | null = 0
  for (const h of holdings.values()) {
    if (!h.size) continue
    if (h.last.payout !== null) {
      settle(h, h.last.payout)
    } else {
      positions.push(h)
      open =
        open === null || h.last.mark === null ? null : safe(open + mulFloor(h.size, h.last.mark, unit))
    }
  }
  if (
    BigInt(cash) + positions.reduce((v, h) => v + BigInt(h.basis), 0n) !==
    BigInt(initial) + BigInt(realized)
  )
    throw Error('UNBALANCED')
  const equity = open === null ? null : safe(cash + open)
  return {
    initial,
    spent,
    received,
    realized,
    cash,
    equity,
    profit: equity === null ? null : equity - initial,
    positions,
    settlements,
    entries: entries.reverse(),
  }
}
export type Result = ReturnType<typeof simulate>
