import { address, atoms, integer, requireFact } from './amount'
import { version, type Period, statuses, type Status } from './model'
import type { Report, verify } from './verify'
import { type Frame } from './publications'
export const periods: Period[] = ['day', 'week', 'month', 'all']
export const streamFor = (p: Period) => 'board/' + p
export const minCandidates = 1000
const maxDisplay = 100
const researchLimit = 20
const days = { day: 1, week: 7, month: 30, all: 0 }
export const shelfLife = (period: Period) => (period === 'all' ? 86700 : 3900)
export type PublicResult = {
  address: string
  name: string
  auditId: string
  checked: number
  economic: string
  trading: string
  realized: string
  change: string
  costs: string
  rebates: string
  liquidity: string
  referral: string
  interest: string
  other: string
  cashIn: string
  cashOut: string
  assetIn: string
  assetOut: string
  denominator: string | null
  buys: number
  orders: number
  transfers: number
  costsChecked: number
  marks: number
  joint: number
  risks: string[]
}
type Place = { wallet: string; rank: number }
type Unranked = { wallet: string; auditId: string; unpriced: number } & (
  { status: 'BOUNDED'; low: string; high: string } | { status: 'ESTIMATED'; estimate: string }
)
export type Rankings = {
  period: Period
  sample: number
  completed: number
  amount: Place[]
  rate: Place[]
  results: PublicResult[]
  counts: Partial<Record<Status, number>>
  rateCount: number
  unranked: Unranked[]
}
export type Candidate = {
  wallet: string
  name?: string
  auditId: string
  report: ReturnType<typeof verify>
}
const validDigest = (s: string) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const label = (s: string) =>
  typeof s === 'string' && s.length <= 100 && s.length > 0 && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)
function compact(c: Candidate, r: Report): PublicResult {
  const { ledger: l, metrics: m, coverage: v } = r
  const { cost, prices } = v
  requireFact(
    m.economic.value !== null &&
      m.trading.value !== null &&
      cost.covered === cost.needed &&
      !cost.unknown &&
      !l.unknownFlow &&
      l.fifo.change.low !== null &&
      !l.assetDifferences.length &&
      l.cashDifference === 0n &&
      !v.transactionDifferences.length &&
      !r.reasons.length,
    'UNVERIFIED_CANDIDATE',
  )
  const realized = Object.values(l.fifo.realized).reduce<bigint>((sum, n) => {
    requireFact(n !== null, 'UNKNOWN_REALIZATION')
    return sum + n
  }, 0n)
  const fallback = c.wallet.slice(0, 8) + '…' + c.wallet.slice(-4)
  return {
    address: c.wallet,
    name: c.name && label(c.name) ? c.name : fallback,
    auditId: c.auditId,
    checked: r.verifiedAt,
    economic: String(m.economic.value),
    trading: String(m.trading.value),
    realized: String(realized),
    change: String(l.fifo.change.low),
    costs: String(l.fees + l.otherCosts),
    rebates: String(l.rebates.maker + l.rebates.taker + l.rebates.refund),
    liquidity: String(l.income.liquidity),
    referral: String(l.income.referral),
    interest: String(l.income.interest),
    other: String(l.income.airdrop + l.income.other),
    cashIn: String(l.externalCashIn),
    cashOut: String(l.externalCashOut),
    assetIn: String(l.externalIn),
    assetOut: String(l.externalOut),
    denominator:
      r.eligible.rate && m.roi.status === 'VERIFIED' && m.roi.denominator !== null
        ? String(m.roi.denominator)
        : null,
    buys: v.publicBuys,
    orders: v.uniqueOrders,
    transfers: l.transfers.length,
    costsChecked: cost.needed,
    marks: prices.count,
    joint: prices.unverified,
    risks: r.risks,
  }
}
type Comparable = { address: string; n: bigint; d: bigint }
function compare(a: Comparable, b: Comparable) {
  const left = a.n * b.d,
    right = b.n * a.d
  return left === right ? 0 : left > right ? -1 : 1
}
export function top(results: PublicResult[], rate: boolean): Place[] {
  const sorted = results
    .filter((r) => !rate || r.denominator !== null)
    .map((r) => ({ address: r.address, n: BigInt(r.economic), d: rate ? BigInt(r.denominator!) : 1n }))
    .sort((a, b) => compare(a, b) || (a.address < b.address ? -1 : 1))
    .slice(0, maxDisplay)
  let rank = 1
  return sorted.map((r, i) => {
    if (i && compare(sorted[i - 1], r)) rank = i + 1
    return { wallet: r.address, rank }
  })
}
export function buildRankings(
  period: Period,
  start: number,
  cutoff: number,
  now: number,
  roster: string[],
  inputs: Iterable<Candidate>,
): Frame<Rankings> {
  const sample = roster.length
  const pending = new Set(roster)
  requireFact(pending.size === sample && sample >= minCandidates, 'PARTIAL_ROSTER')
  const results: PublicResult[] = [],
    counts: Rankings['counts'] = {}
  const unranked: Unranked[] = []
  const ids = new Set<string>()
  for (const c of inputs) {
    const r = c.report
    requireFact(
      pending.delete(address(c.wallet)) &&
        validDigest(c.auditId) &&
        !ids.has(c.auditId) &&
        r.version === version &&
        integer(r.verifiedAt, cutoff) <= now &&
        statuses.includes(r.status) &&
        !['PENDING', 'STALE'].includes(r.status),
      'INVALID_COHORT',
    )
    ids.add(c.auditId)
    requireFact(
      r.wallet === c.wallet &&
        r.period === period &&
        r.range.start === start &&
        r.range.end === cutoff &&
        (!('ledger' in r) || r.expiresAt > now),
      'MIXED_RANGE',
    )
    const status = r.status === 'VERIFIED' && !r.eligible.amount ? 'INCOMPLETE' : r.status
    counts[status] = (counts[status] ?? 0) + 1
    if (status === 'VERIFIED' && 'ledger' in r) results.push(compact(c, r))
    if ((status === 'BOUNDED' || status === 'ESTIMATED') && 'ledger' in r) {
      const base = { wallet: c.wallet, auditId: c.auditId, unpriced: r.coverage.prices.unverified }
      const { bounds, estimate } = r.metrics.economic
      if (status === 'BOUNDED' && bounds?.low != null && bounds?.high != null)
        unranked.push({ ...base, status, low: String(bounds.low), high: String(bounds.high) })
      else if (status === 'ESTIMATED' && estimate !== null)
        unranked.push({ ...base, status, estimate: String(estimate) })
      else throw Error('UNSUPPORTED_VALUE')
    }
  }
  requireFact(!pending.size, 'PARTIAL_ROSTER')
  const amount = top(results, false),
    rate = top(results, true)
  const included = new Set([...amount, ...rate].map((t) => t.wallet))
  const body = {
    period,
    sample,
    completed: ids.size,
    amount,
    rate,
    results: results.filter((r) => included.has(r.address)),
    counts,
    rateCount: results.filter((r) => r.denominator !== null).length,
    unranked: ['BOUNDED', 'ESTIMATED'].flatMap((status) =>
      unranked
        .filter((r) => r.status === status)
        .sort((a, b) => (a.wallet < b.wallet ? -1 : 1))
        .slice(0, researchLimit),
    ),
  }
  const frame = {
    version,
    stream: streamFor(period),
    start,
    cutoff,
    generation: now,
    expires: cutoff + shelfLife(period),
    body,
  } as const
  requireFact(validRankings(frame), 'INVALID_RANKING')
  return frame
}
const unsigned = [
  'costs',
  'rebates',
  'liquidity',
  'referral',
  'interest',
  'other',
  'cashIn',
  'cashOut',
  'assetIn',
  'assetOut',
] as const
const signed = ['economic', 'trading', 'realized', 'change'] as const
const counts = ['buys', 'orders', 'transfers', 'costsChecked', 'marks', 'joint'] as const
const keys = new Set<string>([
  ...unsigned,
  ...signed,
  ...counts,
  'address',
  'name',
  'auditId',
  'checked',
  'risks',
  'denominator',
])
function validateResult(r: PublicResult, cutoff: number, at: number) {
  requireFact(
    Object.keys(r).length === keys.size &&
      Object.keys(r).every((k) => keys.has(k)) &&
      address(r.address) !== '0x' + '0'.repeat(40) &&
      label(r.name) &&
      validDigest(r.auditId) &&
      integer(r.checked, cutoff) <= at &&
      Array.isArray(r.risks) &&
      r.risks.length <= 40 &&
      r.risks.every((k) => typeof k === 'string' && /^[A-Z_]{1,64}$/.test(k)),
    'ROW_HEADER',
  )
  for (const name of counts) integer(r[name])
  const trading = atoms(r.trading)
  for (const name of ['cashIn', 'cashOut', 'assetIn', 'assetOut'] as const) atoms(r[name], false)
  requireFact(
    r.joint <= r.marks &&
      (r.denominator === null || (r.buys > 0 && atoms(r.denominator, false) > 0n)) &&
      trading === atoms(r.realized) + atoms(r.change) - atoms(r.costs, false) + atoms(r.rebates, false) &&
      atoms(r.economic) ===
        trading +
          atoms(r.liquidity, false) +
          atoms(r.referral, false) +
          atoms(r.interest, false) +
          atoms(r.other, false),
    'ROW_IDENTITY',
  )
}
export function validRankings(f: Frame<Rankings>) {
  try {
    const b = f.body
    if (
      !periods.includes(b.period) ||
      f.stream !== streamFor(b.period) ||
      f.expires !== f.cutoff + shelfLife(b.period) ||
      f.start !== (b.period === 'all' ? 0 : f.cutoff - days[b.period] * 86400) ||
      b.completed !== integer(b.sample, minCandidates) ||
      !Array.isArray(b.results) ||
      b.results.length > maxDisplay * 2 ||
      !Array.isArray(b.unranked) ||
      b.unranked.length > researchLimit * 2 ||
      Object.keys(b).length !== 9
    )
      return false
    const all = b.results.length + b.unranked.length
    if (
      new Set([...b.results.map((r) => r.address), ...b.unranked.map((r) => r.wallet)]).size !== all ||
      new Set([...b.results, ...b.unranked].map((r) => r.auditId)).size !== all
    )
      return false
    for (const status of ['BOUNDED', 'ESTIMATED'] as const) {
      const rows = b.unranked.filter((r) => r.status === status)
      if (rows.length !== Math.min(researchLimit, b.counts[status] ?? 0)) return false
      for (const [i, r] of rows.entries()) {
        if (
          !address(r.wallet) ||
          !validDigest(r.auditId) ||
          !integer(r.unpriced, 1) ||
          (i > 0 && r.wallet <= rows[i - 1].wallet)
        )
          return false
        if (r.status === 'BOUNDED') {
          if (atoms(r.low) >= atoms(r.high) || Object.keys(r).length !== 6) return false
        } else {
          atoms(r.estimate)
          if (Object.keys(r).length !== 5) return false
        }
      }
    }
    if (b.unranked.some((r) => r.status !== 'BOUNDED' && r.status !== 'ESTIMATED')) return false
    let n = 0
    for (const [key, value] of Object.entries(b.counts)) {
      if (!statuses.includes(key as Status) || ['STALE', 'PENDING'].includes(key)) return false
      n += integer(value!, 1)
    }
    const verified = b.counts.VERIFIED ?? 0
    if (
      n !== b.sample ||
      integer(b.rateCount) > verified ||
      b.amount.length !== Math.min(verified, maxDisplay) ||
      b.rate.length !== Math.min(b.rateCount, maxDisplay) ||
      new Set([...b.amount, ...b.rate].map((p) => p.wallet)).size !== b.results.length
    )
      return false
    for (const r of b.results) validateResult(r, f.cutoff, f.generation)
    const matches = (list: Place[], rate: boolean) => {
      const expected = top(b.results, rate)
      return (
        Array.isArray(list) &&
        expected.length === list.length &&
        expected.every(
          (p, i) =>
            list[i].wallet === p.wallet && list[i].rank === p.rank && Object.keys(list[i]).length === 2,
        )
      )
    }
    return matches(b.amount, false) && matches(b.rate, true)
  } catch {
    return false
  }
}
